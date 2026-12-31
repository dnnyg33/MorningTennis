/**
 * Paid ladder seasons: organizer payout accounts, registration charges, and the
 * Stripe webhook that is the only thing allowed to call a registration paid.
 *
 * Money moves by Stripe Connect destination charges. Each group opens its own
 * Express account and does its own identity checks with Stripe; we never hold
 * their bank details. A registration charge is created with:
 *
 *   transfer_data.destination = the group's connected account
 *   on_behalf_of              = the same account
 *   application_fee_amount    = our cut, and nothing else
 *
 * on_behalf_of makes the organizer the merchant of record: their name on the
 * player's statement, their liability for a chargeback, and Stripe's processing
 * fee taken from their side of the split. See payments_fees.js for how the
 * split is worked out, including why the processing fee is deliberately absent
 * from application_fee_amount.
 *
 * A registration is *never* marked paid by the client. The app saying a payment
 * sheet succeeded is a hint for the UI and nothing more; the webhook is the
 * only writer of a paid status, because it is the only report that is signed.
 */

const admin = require("firebase-admin");
const functions = require("firebase-functions");
const { defineSecret } = require("firebase-functions/params");

const fees = require("./payments_fees.js");
const auth = require("./auth.js");

module.exports.createPayoutAccount = createPayoutAccount;
module.exports.payoutAccountStatus = payoutAccountStatus;
module.exports.setSeasonPrice = setSeasonPrice;
module.exports.createRegistrationIntent = createRegistrationIntent;
module.exports.handleWebhook = handleWebhook;
module.exports.registrationPath = registrationPath;
module.exports.entryFeeBlockReason = entryFeeBlockReason;
module.exports.seasonPrice = seasonPrice;
module.exports.hasPaidEntry = hasPaidEntry;

// Set with: firebase functions:secrets:set STRIPE_SECRET_KEY
const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");
module.exports.SECRETS = [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET];

// Realtime Database paths.
const CONNECT_ACCOUNTS = "connect_accounts"; // connect_accounts/{groupId}
const PAID_SEASONS = "paid_seasons";         // paid_seasons/{groupId}/{seasonId}
const REGISTRATIONS = "registrations";       // registrations/{groupId}/{seasonId}/{userId}
const GROUPS = "groups-v2";

/**
 * Our cut of an entry fee: 5%, floored at 50c so a cheap season is still worth
 * carrying. Set here rather than per group -- an organizer may choose who pays
 * it (see FEE_MODES) but not what it is.
 */
const PLATFORM_FEE_BPS = 500;
const PLATFORM_FEE_MIN_CENTS = 50;

/** Registration states. Only the webhook may move one to `paid`. */
const STATUS = Object.freeze({
    pending: "pending",   // slot held, payment not yet confirmed
    paid: "paid",         // Stripe told us, over a signed webhook, that it settled
    failed: "failed",
    refunded: "refunded",
});
module.exports.STATUS = STATUS;

/** Lazily built so a cold start without the secret still boots the other routes. */
let stripeClient = null;
function stripe() {
    if (stripeClient == null) {
        stripeClient = require("stripe")(STRIPE_SECRET_KEY.value());
    }
    return stripeClient;
}

function registrationPath(groupId, seasonId, userId) {
    return `${REGISTRATIONS}/${groupId}/${seasonId}/${userId}`;
}

/** Our cut of [entryCents], by the rule above. */
function platformFeeFor(entryCents) {
    if (entryCents <= 0) return 0;
    return Math.max(PLATFORM_FEE_MIN_CENTS, Math.round((entryCents * PLATFORM_FEE_BPS) / 10000));
}
module.exports.platformFeeFor = platformFeeFor;

/**
 * POST /v1/payments/createPayoutAccount   (auth + group admin)
 * body: { groupId, returnUrl, refreshUrl }
 *
 * Opens the group's Express account if it has none, then hands back a one-shot
 * onboarding link. The link expires quickly and is single-use, so this is
 * called again every time the organizer wants to resume -- the account id on
 * record is reused, and a second account is never created for a group.
 */
async function createPayoutAccount(req, res) {
    try {
        const { groupId, returnUrl, refreshUrl } = req.body || {};
        if (!returnUrl || !refreshUrl) {
            res.status(400).json({ error: "returnUrl and refreshUrl are required." });
            return;
        }

        const ref = admin.database().ref(CONNECT_ACCOUNTS).child(groupId);
        const existing = (await ref.get()).val();
        let accountId = existing?.accountId;

        if (!accountId) {
            const groupName = (await admin.database().ref(GROUPS).child(groupId).child("name").get()).val();
            const account = await stripe().accounts.create({
                type: "express",
                business_profile: {
                    name: groupName || undefined,
                    product_description: "Tennis ladder season entry fees",
                },
                // The group's own id, so a webhook about this account can be
                // traced back without a reverse lookup table.
                metadata: { groupId },
            });
            accountId = account.id;
            await ref.update({
                accountId,
                chargesEnabled: false,
                payoutsEnabled: false,
                createdBy: req.userId,
                createdAt: admin.database.ServerValue.TIMESTAMP,
            });
        }

        const link = await stripe().accountLinks.create({
            account: accountId,
            type: "account_onboarding",
            return_url: returnUrl,
            refresh_url: refreshUrl,
        });

        res.status(200).json({ data: { accountId, onboardingUrl: link.url } });
    } catch (e) {
        functions.logger.error("createPayoutAccount failed", { error: String(e?.message || e) });
        res.status(500).json({ error: "Couldn't start payout setup. Please try again." });
    }
}

/**
 * POST /v1/payments/payoutAccountStatus   (auth + group admin)
 * body: { groupId }
 *
 * Asks Stripe rather than trusting what we last stored: onboarding finishes on
 * Stripe's site, and the account.updated webhook can arrive after the organizer
 * is already back in the app looking at this screen.
 */
async function payoutAccountStatus(req, res) {
    try {
        const { groupId } = req.body || {};
        const stored = (await admin.database().ref(CONNECT_ACCOUNTS).child(groupId).get()).val();
        if (!stored?.accountId) {
            res.status(200).json({ data: { connected: false } });
            return;
        }

        const account = await stripe().accounts.retrieve(stored.accountId);
        const status = {
            connected: true,
            accountId: account.id,
            chargesEnabled: account.charges_enabled === true,
            payoutsEnabled: account.payouts_enabled === true,
            // What Stripe is still waiting on, so the app can say so plainly
            // instead of leaving the organizer at a dead end.
            needs: account.requirements?.currently_due || [],
        };
        await admin.database().ref(CONNECT_ACCOUNTS).child(groupId).update({
            chargesEnabled: status.chargesEnabled,
            payoutsEnabled: status.payoutsEnabled,
            updatedAt: admin.database.ServerValue.TIMESTAMP,
        });

        res.status(200).json({ data: status });
    } catch (e) {
        functions.logger.error("payoutAccountStatus failed", { error: String(e?.message || e) });
        res.status(500).json({ error: "Couldn't read your payout status. Please try again." });
    }
}

/**
 * POST /v1/payments/setSeasonPrice   (auth + group admin)
 * body: { groupId, seasonId, entryCents, feeMode, capacity, registrationDeadline }
 *
 * Refuses to price a season before the group can actually take money, so an
 * organizer can't publish a sign-up page that collects nothing.
 */
async function setSeasonPrice(req, res) {
    try {
        const { groupId, seasonId, entryCents, feeMode, capacity, registrationDeadline } = req.body || {};
        if (!seasonId) {
            res.status(400).json({ error: "seasonId is required." });
            return;
        }
        if (!Number.isInteger(entryCents) || entryCents < 0) {
            res.status(400).json({ error: "Entry fee must be a whole number of cents." });
            return;
        }

        const account = (await admin.database().ref(CONNECT_ACCOUNTS).child(groupId).get()).val();
        if (!account?.chargesEnabled) {
            res.status(400).json({ error: "Finish setting up payouts before charging for a season." });
            return;
        }

        const platformFeeCents = platformFeeFor(entryCents);
        // Throws on anything nonsensical, before it is stored rather than after.
        const preview = fees.priceBreakdown({ entryCents, platformFeeCents, feeMode });

        await admin.database().ref(PAID_SEASONS).child(groupId).child(seasonId).update({
            entryCents,
            feeMode: preview.feeMode,
            platformFeeCents,
            currency: "usd",
            capacity: Number.isInteger(capacity) && capacity > 0 ? capacity : null,
            registrationDeadline: Number.isInteger(registrationDeadline) ? registrationDeadline : null,
            updatedBy: req.userId,
            updatedAt: admin.database.ServerValue.TIMESTAMP,
        });

        res.status(200).json({ data: { result: "success", preview } });
    } catch (e) {
        functions.logger.error("setSeasonPrice failed", { error: String(e?.message || e) });
        res.status(500).json({ error: String(e?.message || e) });
    }
}

/**
 * POST /v1/payments/createRegistrationIntent   (auth)
 * body: { groupId, seasonId }
 *
 * Holds a slot and hands back what the payment sheet needs. The caller is the
 * verified token holder -- a body may not name who is registering, or one
 * player could buy another's entry and take their slot.
 *
 * The slot is reserved in a transaction *before* the charge exists, so a full
 * season can't oversell to two people who tapped at once. A reservation that
 * never gets paid leaves a `pending` row, which is what a sweep would collect;
 * capacity counts only rows that are pending or paid.
 */
async function createRegistrationIntent(req, res) {
    try {
        const { groupId, seasonId } = req.body || {};
        const userId = req.userId;
        if (!groupId || !seasonId) {
            res.status(400).json({ error: "groupId and seasonId are required." });
            return;
        }

        const season = (await admin.database().ref(PAID_SEASONS).child(groupId).child(seasonId).get()).val();
        if (!season) {
            res.status(404).json({ error: "That season isn't taking registrations." });
            return;
        }
        if (Number.isInteger(season.registrationDeadline) && Date.now() > season.registrationDeadline) {
            res.status(400).json({ error: "Registration for this season has closed." });
            return;
        }

        const account = (await admin.database().ref(CONNECT_ACCOUNTS).child(groupId).get()).val();
        if (!account?.accountId || !account.chargesEnabled) {
            res.status(400).json({ error: "This group can't accept payments yet." });
            return;
        }

        const breakdown = fees.priceBreakdown({
            entryCents: season.entryCents,
            platformFeeCents: season.platformFeeCents ?? platformFeeFor(season.entryCents),
            feeMode: season.feeMode,
        });

        const slot = await reserveSlot({ groupId, seasonId, userId, capacity: season.capacity });
        if (slot.alreadyPaid) {
            res.status(400).json({ error: "You're already registered for this season." });
            return;
        }
        if (!slot.reserved) {
            res.status(409).json({ error: "This season is full." });
            return;
        }

        const intent = await stripe().paymentIntents.create({
            amount: breakdown.total,
            currency: season.currency || "usd",
            automatic_payment_methods: { enabled: true },
            application_fee_amount: breakdown.applicationFee,
            on_behalf_of: account.accountId,
            transfer_data: { destination: account.accountId },
            // The webhook has no other way back to the row this belongs to.
            metadata: { groupId, seasonId, userId },
        }, {
            // A retried tap reuses the intent instead of creating a second
            // charge. Scoped to the slot, so a genuine re-registration after a
            // refund still gets its own.
            idempotencyKey: `reg_${groupId}_${seasonId}_${userId}_${slot.attempt}`,
        });

        await admin.database().ref(registrationPath(groupId, seasonId, userId)).update({
            paymentIntentId: intent.id,
            totalCents: breakdown.total,
            entryCents: breakdown.entry,
            applicationFeeCents: breakdown.applicationFee,
            feeMode: breakdown.feeMode,
        });

        res.status(200).json({
            data: {
                clientSecret: intent.client_secret,
                paymentIntentId: intent.id,
                breakdown,
            },
        });
    } catch (e) {
        functions.logger.error("createRegistrationIntent failed", { error: String(e?.message || e) });
        res.status(500).json({ error: "Couldn't start that payment. Please try again." });
    }
}

/**
 * Claims a place for [userId], honouring [capacity].
 *
 * Runs as a transaction on the season's whole registration list, because
 * deciding whether there is room means counting siblings -- a transaction on
 * the single row could not see them, and two simultaneous joins would both
 * believe they got the last place.
 */
async function reserveSlot({ groupId, seasonId, userId, capacity }) {
    const ref = admin.database().ref(REGISTRATIONS).child(groupId).child(seasonId);
    let alreadyPaid = false;
    let attempt = 1;

    const result = await ref.transaction((current) => {
        const rows = current || {};
        const mine = rows[userId];

        if (mine?.status === STATUS.paid) {
            alreadyPaid = true;
            return current; // leave it be
        }

        // A previous try that failed or was abandoned is re-used rather than
        // duplicated; its attempt number goes up so the new charge gets a fresh
        // idempotency key.
        attempt = (mine?.attempt || 0) + 1;

        const taken = Object.entries(rows).filter(
            ([id, row]) => id !== userId && (row?.status === STATUS.paid || row?.status === STATUS.pending),
        ).length;
        if (Number.isInteger(capacity) && capacity > 0 && taken >= capacity) {
            return; // abort: no room
        }

        rows[userId] = {
            ...(mine || {}),
            status: STATUS.pending,
            attempt,
            userId,
            createdAt: mine?.createdAt || Date.now(),
        };
        return rows;
    });

    return { reserved: result.committed && !alreadyPaid, alreadyPaid, attempt };
}

/**
 * POST /v1/payments/webhook   (no auth -- authenticated by Stripe's signature)
 *
 * Mounted with a raw body parser, because the signature is computed over the
 * exact bytes Stripe sent and any re-serialization breaks it.
 *
 * Everything here is idempotent: Stripe retries on any non-2xx, and will
 * happily deliver the same event twice on a good day.
 */
async function handleWebhook(req, res) {
    let event;
    try {
        event = stripe().webhooks.constructEvent(
            req.body, // Buffer, thanks to express.raw
            req.get("stripe-signature"),
            STRIPE_WEBHOOK_SECRET.value(),
        );
    } catch (e) {
        // An unverifiable body is not Stripe. Never act on it.
        functions.logger.warn("Rejected an unsigned webhook", { error: String(e?.message || e) });
        res.status(400).send(`Webhook signature verification failed`);
        return;
    }

    try {
        switch (event.type) {
            case "payment_intent.succeeded":
                await markRegistration(event.data.object, STATUS.paid);
                break;
            case "payment_intent.payment_failed":
                await markRegistration(event.data.object, STATUS.failed);
                break;
            case "charge.refunded":
                // Fires for partial refunds too. Only a full refund ends an
                // entry -- an organizer handing back part of a fee (a late
                // start, a goodwill discount) hasn't removed the player.
                if (event.data.object?.refunded === true) {
                    await markRegistration(event.data.object, STATUS.refunded);
                } else {
                    functions.logger.info("Partial refund, entry kept", {
                        charge: event.data.object?.id,
                        amountRefunded: event.data.object?.amount_refunded,
                    });
                }
                break;
            case "account.updated":
                await syncAccount(event.data.object);
                break;
            default:
                // Everything else is subscribed to for later, not an error.
                functions.logger.info("Ignoring webhook event", { type: event.type });
        }
        res.status(200).json({ received: true });
    } catch (e) {
        // A 500 asks Stripe to retry, which is what we want for a transient
        // database failure -- the alternative is a paid player with no place.
        functions.logger.error("Webhook handling failed", {
            type: event.type,
            id: event.id,
            error: String(e?.message || e),
        });
        res.status(500).json({ error: "handler failed" });
    }
}

/**
 * Writes the outcome of a charge onto its registration.
 *
 * The row is found through the intent's metadata, which we set when creating
 * it. A charge with no metadata isn't one of ours -- it is logged and dropped
 * rather than guessed at.
 */
async function markRegistration(object, status) {
    const metadata = object?.metadata || {};
    const { groupId, seasonId, userId } = metadata;
    if (!groupId || !seasonId || !userId) {
        functions.logger.warn("Charge carried no registration metadata", { id: object?.id });
        return;
    }

    const ref = admin.database().ref(registrationPath(groupId, seasonId, userId));
    await ref.transaction((row) => {
        const current = row || { userId };
        // A late-arriving failure for an intent that already settled must not
        // undo the payment. Events are not guaranteed to arrive in order.
        if (current.status === STATUS.paid && status === STATUS.failed) {
            return current;
        }
        // Likewise a late success for a charge that has since been refunded.
        // Re-registering after a refund resets the row to pending first (see
        // reserveSlot), so this never blocks a genuine second payment.
        if (current.status === STATUS.refunded && status === STATUS.paid) {
            return current;
        }
        return {
            ...current,
            status,
            paymentIntentId: object.payment_intent || object.id || current.paymentIntentId,
            [status === STATUS.paid ? "paidAt" : "updatedAt"]: Date.now(),
        };
    });

    functions.logger.info("Registration updated from webhook", { groupId, seasonId, userId, status });
}

/** Keeps the stored payout readiness in step with Stripe's view of it. */
async function syncAccount(account) {
    const groupId = account?.metadata?.groupId;
    if (!groupId) return;
    await admin.database().ref(CONNECT_ACCOUNTS).child(groupId).update({
        chargesEnabled: account.charges_enabled === true,
        payoutsEnabled: account.payouts_enabled === true,
        updatedAt: admin.database.ServerValue.TIMESTAMP,
    });
}

/**
 * What a season charges, or null when it charges nothing.
 *
 * A season priced at zero is free however it got that way, so it reads the same
 * as a season that was never priced -- callers get one answer to check.
 */
async function seasonPrice(groupId, seasonId) {
    const stored = (
        await admin.database().ref(PAID_SEASONS).child(groupId).child(seasonId).get()
    ).val();
    if (stored == null) return null;
    const entryCents = stored.entryCents;
    if (!Number.isInteger(entryCents) || entryCents <= 0) return null;
    return stored;
}

/** Whether this player's entry has actually settled. */
async function hasPaidEntry(playerId, groupId, seasonId) {
    const row = (
        await admin.database().ref(registrationPath(groupId, seasonId, playerId)).get()
    ).val();
    // Compared against `paid` rather than "not failed": a pending attempt is a
    // held slot, not an entry, and a status this build doesn't recognise must
    // never read as paid.
    return row?.status === STATUS.paid;
}

/**
 * Why [playerId] may not take part in this season, or null when they may.
 *
 * The gate for paid seasons. It is applied where matches are *created*, which
 * is the only door into a season: standings are a pure replay of the match log,
 * so a player who cannot get a match written can never appear in them. There is
 * no second filter on the standings, and there should not be -- it would be a
 * separate copy of this rule, free to disagree with it.
 *
 * Returns null, meaning "allowed", for:
 *   - a free season, which is every season that predates paid entry;
 *   - a group admin, who runs the season and is exempt from its fee;
 *   - anyone whose entry has settled.
 *
 * Note there is no grandfathering: pricing a season blocks every unpaid player
 * in it at once, including people who have been playing it all along. That is
 * deliberate, and it is why the message says what to do about it rather than
 * only that something is wrong.
 *
 * [displayName] names a player other than the caller, which switches the
 * message from second to third person. Null means the caller themselves.
 */
async function entryFeeBlockReason({ playerId, groupId, seasonId, group, displayName = null }) {
    const price = await seasonPrice(groupId, seasonId);
    if (price == null) return null;

    // Checked before the registration read: an admin never needs one.
    if (await auth.isAdminOf(playerId, group)) return null;

    if (await hasPaidEntry(playerId, groupId, seasonId)) return null;

    const amount = formatCents(price.entryCents);
    return displayName == null
        ? `This season has a ${amount} entry fee. Sign up and pay to report matches.`
        : `${displayName} hasn't paid the ${amount} entry fee for this season yet.`;
}

/** Cents as "$40.00", for a message a player will read. */
function formatCents(cents) {
    const whole = Math.floor(Math.abs(cents) / 100);
    const part = String(Math.abs(cents) % 100).padStart(2, "0");
    return `${cents < 0 ? "-" : ""}$${whole}.${part}`;
}
