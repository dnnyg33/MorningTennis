/**
 * What a paid season charges, and how the charge is split.
 *
 * Kept apart from payments.js and free of Stripe and the database so the
 * arithmetic can be asserted on directly -- this is the one place where getting
 * a number wrong quietly moves somebody else's money.
 *
 * Every amount here is an integer count of cents. Currency is never a float.
 */

// Function declarations hoist, so they are exported here as everything else in
// this codebase does. The constants below cannot be -- they are exported at the
// point they are defined instead.
module.exports.priceBreakdown = priceBreakdown;
module.exports.normalizeFeeMode = normalizeFeeMode;

/**
 * Who carries the processing cost and our cut.
 *
 * passOn:  the player is charged extra so the organizer banks the entry fee
 *          whole. What ticketing sites do, shown as a separate "service fee".
 * absorb:  the player is charged exactly the entry fee and the organizer banks
 *          less. Cleaner price, smaller payout.
 *
 * Chosen per group, so both have to work everywhere a price is displayed.
 */
const FEE_MODES = Object.freeze({
    passOn: "passOn",
    absorb: "absorb",
});
module.exports.FEE_MODES = FEE_MODES;

/**
 * Stripe's US card rate: 2.9% + 30c. Named here rather than inlined because it
 * shows up in a gross-up divisor where a bare "0.971" would be unreadable.
 *
 * This is an *estimate*. The rate genuinely varies -- international cards and
 * some wallets cost more -- and Stripe reports what it actually took on the
 * balance transaction after the fact. So the organizer's payout in passOn mode
 * lands very close to the entry fee rather than exactly on it, and nothing here
 * should be presented to anyone as a guarantee.
 */
const STRIPE_PERCENT_BPS = 290; // basis points, i.e. 2.9%
const STRIPE_FIXED_CENTS = 30;
module.exports.STRIPE_PERCENT_BPS = STRIPE_PERCENT_BPS;
module.exports.STRIPE_FIXED_CENTS = STRIPE_FIXED_CENTS;

/** Basis points as a whole number, so 10000 bps = 1. */
const BPS_DIVISOR = 10000;

/**
 * Reads a stored fee mode, falling back to absorbing.
 *
 * Absorb is the safer default for anything unset or unrecognized: it charges
 * the player exactly the advertised price. Defaulting the other way would add
 * an unexplained surcharge to a group that never chose one.
 */
function normalizeFeeMode(value) {
    return value === FEE_MODES.passOn ? FEE_MODES.passOn : FEE_MODES.absorb;
}

/**
 * What to charge, and what to keep, for one registration.
 *
 * Returns { total, applicationFee, entry, platformFee, estimatedStripeFee,
 *           estimatedOrganizerNet, feeMode }, all in cents.
 *
 * `total` is what the player's card is charged. `applicationFee` is what Stripe
 * moves to us out of it -- our cut, and nothing else. Charges are created with
 * on_behalf_of set to the organizer's connected account, which makes them the
 * merchant of record and puts Stripe's processing fee on their side of the
 * split, so it is deliberately absent from applicationFee. Adding it there
 * would bill them for it twice.
 *
 * passOn solves for the total that leaves the organizer whole after Stripe
 * takes its cut of that same total:
 *
 *     total - platformFee - (rate * total + fixed) = entry
 *     total * (1 - rate)                           = entry + platformFee + fixed
 *     total                                        = (entry + platformFee + fixed) / (1 - rate)
 *
 * Rounding up gives the odd leftover cent to the organizer rather than to us.
 */
function priceBreakdown({ entryCents, platformFeeCents, feeMode }) {
    const entry = requireNonNegativeInt(entryCents, "entryCents");
    const platformFee = requireNonNegativeInt(platformFeeCents, "platformFeeCents");
    const mode = normalizeFeeMode(feeMode);

    let total;
    if (mode === FEE_MODES.passOn) {
        const netBps = BPS_DIVISOR - STRIPE_PERCENT_BPS;
        total = Math.ceil(
            ((entry + platformFee + STRIPE_FIXED_CENTS) * BPS_DIVISOR) / netBps,
        );
    } else {
        total = entry;
    }

    const estimatedStripeFee = estimateStripeFee(total);

    // Our cut can't exceed what was collected. A free season with a platform fee
    // configured, or an entry too small to cover the fee in absorb mode, would
    // otherwise ask Stripe to transfer more than the charge holds and be
    // rejected -- so it is clamped, and the organizer simply nets nothing.
    const applicationFee = Math.max(0, Math.min(platformFee, total));

    return {
        feeMode: mode,
        entry,
        platformFee,
        total,
        applicationFee,
        estimatedStripeFee,
        estimatedOrganizerNet: Math.max(0, total - applicationFee - estimatedStripeFee),
    };
}

/** Stripe's cut of a charge of [totalCents], rounded as Stripe rounds it. */
function estimateStripeFee(totalCents) {
    if (totalCents <= 0) return 0;
    return Math.round((totalCents * STRIPE_PERCENT_BPS) / BPS_DIVISOR) + STRIPE_FIXED_CENTS;
}

/**
 * Amounts arrive from admin input and from the database, so a string, a float
 * or a negative is a real possibility and none of them may reach Stripe.
 */
function requireNonNegativeInt(value, name) {
    if (!Number.isInteger(value) || value < 0) {
        throw new Error(`${name} must be a whole number of cents, got ${JSON.stringify(value)}`);
    }
    return value;
}
