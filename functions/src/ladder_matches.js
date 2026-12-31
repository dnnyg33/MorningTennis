const admin = require("firebase-admin");
const ladder = require("./ladder.js");
const notifications = require("./notifications.js");
const utilities = require("./utilities.js");
const payments = require("./payments.js");

module.exports.reportLadderMatch = reportLadderMatch;
module.exports.deleteLadderMatch = deleteLadderMatch;
module.exports.disputeLadderMatch = disputeLadderMatch;
module.exports.withdrawLadderMatch = withdrawLadderMatch;
module.exports.setLadderMatchVideo = setLadderMatchVideo;
module.exports.validateSets = validateSets;
module.exports.summarizeSets = summarizeSets;
module.exports.normalizeBalls = normalizeBalls;
module.exports.normalizeVideoUrl = normalizeVideoUrl;
module.exports.partnershipKey = partnershipKey;
module.exports.partnershipsIn = partnershipsIn;
module.exports.partnerRepeatLimit = partnerRepeatLimit;
module.exports.singlesPairIn = singlesPairIn;
module.exports.singlesPerOpponentLimit = singlesPerOpponentLimit;
module.exports.ballPointsAllowed = ballPointsAllowed;

// Realtime Database paths.
const LADDER_MATCHES = "ladder_matches"; // ladder_matches/{groupId}/{seasonId}/{matchId}
const GROUPS = "groups-v2";
const USERS = "approvedNumbers";
const MEMBER_RANKINGS = "member_rankings"; // member_rankings/{groupId}/{firebaseId}/suspended

const MAX_SETS = 5;

// How many times one pair may partner in a season when the season doesn't say.
// Seasons created before doubles existed carry no limit of their own.
const DEFAULT_MAX_PARTNER_REPEATS = 3;

// Ladder play is switched on per group by us, at groups-v2/{groupId}/ladderEnabled.
// A group can set a season up before then, but nothing may be written to the log
// until the flag is flipped -- the app says the same on its Ladder tab.
const LADDER_DISABLED_ERROR =
    "Ladder play isn't active for this group yet. Contact support@tengentllc.com to have it enabled.";

/**
 * POST /v1/reportLadderMatch
 * body: { id, groupId, seasonId, reportedBy, opponentId, partnerId,
 *         opponentPartnerId, sets, timestamp, balls, videoUrl }
 *
 * Rejected outright unless the group's ladder has been switched on -- see
 * [ladderIsEnabled]. Every other write here is gated the same way.
 *
 * A match is doubles when it names both partners; singles otherwise. Doubles is
 * off unless the season allows it, and a pair may only partner so many times in
 * a season -- see [partnerRepeatLimit]. Singles has a limit of its own: the same
 * two players may only meet so many times in a season, when the season sets one
 * -- see [singlesPerOpponentLimit].
 *
 * Records a match and applies its points immediately -- no approval step. Because
 * standings are a pure replay of the match log (see ladder.js), "applying" a
 * match is just writing it: the next standings read scores it in context.
 *
 * Upsert keyed on `id`:
 *   - id absent/null -> create a new match (every player must be a group member).
 *   - id present      -> edit that match's score. Only a participant or a group
 *                        admin may edit, and the score is re-validated. Every
 *                        later match is automatically re-scored on the next read.
 */
async function reportLadderMatch(req, res) {
    const body = req.body || {};
    const { groupId, seasonId, reportedBy, opponentId, sets, timestamp } = body;
    const editingId = body.id ?? null;
    const partnerId = emptyToNull(body.partnerId);
    const opponentPartnerId = emptyToNull(body.opponentPartnerId);
    const isDoubles = partnerId != null || opponentPartnerId != null;

    if (!groupId || !seasonId || !reportedBy || !opponentId) {
        res.status(400).send({ error: "A group, a ladder season, and both players are required to report a match." });
        return;
    }
    if (reportedBy === opponentId) {
        res.status(400).send({ error: "You can't report a match against yourself." });
        return;
    }
    if (isDoubles && (partnerId == null || opponentPartnerId == null)) {
        res.status(400).send({ error: "A doubles match needs all four players." });
        return;
    }

    const players = isDoubles
        ? [reportedBy, partnerId, opponentId, opponentPartnerId]
        : [reportedBy, opponentId];
    if (new Set(players).size !== players.length) {
        res.status(400).send({ error: "Each player can only appear once in a match." });
        return;
    }

    const setsError = validateSets(sets);
    if (setsError != null) {
        res.status(400).send({ error: setsError });
        return;
    }

    const summary = summarizeSets(sets);
    if (summary.winnerIsReporter == null) {
        res.status(400).send({ error: "This match doesn't have a winner. Report the score once the match is finished." });
        return;
    }

    const balls = normalizeBalls(body.balls, players);
    if (balls.error != null) {
        res.status(400).send({ error: balls.error });
        return;
    }

    const videoUrl = normalizeVideoUrl(body.videoUrl);
    if (videoUrl.error != null) {
        res.status(400).send({ error: videoUrl.error });
        return;
    }

    try {
        const group = (await admin.database().ref(GROUPS).child(groupId).get()).val();
        if (group == null) {
            res.status(404).send({ error: "We couldn't find that group." });
            return;
        }

        if (!ladderIsEnabled(group)) {
            res.status(403).send({ error: LADDER_DISABLED_ERROR });
            return;
        }

        // A suspended member can't touch the ladder -- neither reporting a new
        // match nor editing an old one -- so the suspension actually holds.
        if (await isSuspended(reportedBy, groupId)) {
            res.status(403).send({ error: "Your account is inactive in this group, so you can't report ladder matches." });
            return;
        }

        const seasonRef = admin.database().ref(LADDER_MATCHES).child(groupId).child(seasonId);

        let ref;
        let reportedAt = Date.now();
        if (editingId != null) {
            // Editing an existing match.
            ref = seasonRef.child(editingId);
            const existing = (await ref.get()).val();
            if (existing == null) {
                res.status(404).send({ error: "We couldn't find the match you're trying to edit." });
                return;
            }
            if (!canManage(existing, reportedBy, group)) {
                res.status(403).send({ error: "Only a player in this match or a group admin can edit it." });
                return;
            }
            reportedAt = existing.reportedAt ?? reportedAt;
        } else {
            // New match. Enforce the running season and group membership only on
            // create -- an edit of an old match must stay possible after the
            // season ends or a player leaves.
            const currentSeason = group.ladderSeason;
            if (currentSeason == null || currentSeason.id !== seasonId) {
                res.status(400).send({ error: "That ladder season isn't running for this group." });
                return;
            }
            if (currentSeason.endTimestamp != null && Date.now() > currentSeason.endTimestamp) {
                res.status(400).send({ error: "That ladder season has ended." });
                return;
            }
            // Doubles is a season setting: a season that didn't opt in only
            // takes singles, and one created before doubles existed never did.
            if (isDoubles && currentSeason.allowDoubles !== true) {
                res.status(400).send({ error: "This ladder season doesn't allow doubles matches." });
                return;
            }

            if (!await isGroupMember(reportedBy, groupId)) {
                res.status(403).send({ error: "You're not a member of that group." });
                return;
            }
            // A paid season is closed to anyone who hasn't paid into it. Create
            // only, like the checks above: an edit to a match already logged
            // has to stay possible, and the entry it was played under was
            // settled when it was written.
            const ownFeeBlock = await payments.entryFeeBlockReason({
                playerId: reportedBy,
                groupId,
                seasonId,
                group,
            });
            if (ownFeeBlock != null) {
                res.status(402).send({ error: ownFeeBlock });
                return;
            }
            // Everyone else in the match has to be a member in good standing --
            // a suspended player can't appear in a result at all.
            const others = players.filter((playerId) => playerId !== reportedBy);
            for (const playerId of others) {
                const [isMember, suspended] = await Promise.all([
                    isGroupMember(playerId, groupId),
                    isSuspended(playerId, groupId),
                ]);
                const who = await playerName(playerId);
                if (!isMember) {
                    res.status(400).send({ error: `${who} isn't a member of that group.` });
                    return;
                }
                if (suspended) {
                    res.status(400).send({ error: `${who}'s account is inactive in this group, so you can't report a match with them.` });
                    return;
                }
                // Checked for every player, not just the reporter -- otherwise
                // one paid-up player could walk an unpaid one into the
                // standings simply by naming them in a result.
                const feeBlock = await payments.entryFeeBlockReason({
                    playerId,
                    groupId,
                    seasonId,
                    group,
                    displayName: who,
                });
                if (feeBlock != null) {
                    res.status(402).send({ error: feeBlock });
                    return;
                }
            }

            ref = seasonRef.push();
        }

        if (isDoubles) {
            const limitError = await partnershipLimitError({
                groupId,
                seasonId,
                group,
                reportedBy,
                pairs: [[reportedBy, partnerId], [opponentId, opponentPartnerId]],
                excludeMatchId: editingId,
            });
            if (limitError != null) {
                res.status(400).send({ error: limitError });
                return;
            }
        } else {
            const limitError = await singlesLimitError({
                groupId,
                seasonId,
                group,
                reportedBy,
                opponentId,
                excludeMatchId: editingId,
            });
            if (limitError != null) {
                res.status(400).send({ error: limitError });
                return;
            }
        }

        // A season that doesn't pay for balls stores no ball answers, so an old
        // or hand-rolled client can't earn an award the group switched off. The
        // matches already logged keep theirs -- the setting applies to what is
        // reported from here on.
        const season = await ladder.resolveSeason(groupId, seasonId, group);
        const ballsValue = ballPointsAllowed(season) ? balls.value : null;

        // Sides, not individuals: the scorer treats a singles match as a pair of
        // one-player teams, so the same two fields describe both kinds.
        const reporterSide = isDoubles ? [reportedBy, partnerId] : [reportedBy];
        const opposingSide = isDoubles ? [opponentId, opponentPartnerId] : [opponentId];
        const winnerIds = summary.winnerIsReporter ? reporterSide : opposingSide;
        const loserIds = summary.winnerIsReporter ? opposingSide : reporterSide;
        const winnerId = winnerIds[0];
        const loserId = loserIds[0];

        const match = {
            id: ref.key,
            groupId,
            seasonId,
            reportedBy,
            opponentId,
            // Null on a singles match, which is what makes it a singles match.
            partnerId,
            opponentPartnerId,
            sets: summary.sets,
            // Who brought the balls, worth a few points either way at scoring
            // time. Null on a client that doesn't ask the question yet, and on
            // a season that doesn't pay for them.
            balls: ballsValue,
            // Optional link to a recording, shown on the result. Worth no
            // points; null when the reporter didn't offer one.
            videoUrl: videoUrl.value,
            // Every player on each side, which is what the replay scores from.
            // The singular fields stay for anything written before doubles.
            winnerIds,
            loserIds,
            winnerId,
            loserId,
            reporterSetsWon: summary.reporterSets,
            opponentSetsWon: summary.opponentSets,
            reporterGamesWon: summary.reporterGames,
            opponentGamesWon: summary.opponentGames,
            // When the match was played, per the client. Falls back to now so a
            // record always has a time to sort the replay by.
            timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
            reportedAt,
            updatedAt: Date.now(),
        };

        await ref.set(match);

        // Nothing here approves a result, so the other players in the match are
        // told it exists -- they are the ones who can contest it. Awaited before
        // the response because work left running after it may be killed, and it
        // swallows its own failures so a push never costs a logged match.
        await notifications.run_ladderMatchReportedNotification(match, { isEdit: editingId != null });

        // Return the freshly replayed standings so the client can render the new
        // board without a second round trip.
        const rows = await ladder.buildStandings(groupId, seasonId);
        res.status(200).send({
            data: {
                result: editingId != null ? "updated" : "success",
                match,
                standings: { seasonId, rows },
            },
        });
    } catch (e) {
        console.error("reportLadderMatch error", e);
        res.status(500).send({ error: "We couldn't report that match. Please try again." });
    }
}

/**
 * DELETE via POST /v1/deleteLadderMatch
 * body: { groupId, seasonId, matchId, userId }
 *
 * Removes a match from the log. The next standings read simply replays what's
 * left, so every later match is re-scored correctly with the deleted one gone.
 * Idempotent: deleting an already-gone match still returns the current standings.
 */
async function deleteLadderMatch(req, res) {
    const body = req.body || {};
    const { groupId, seasonId, matchId, userId } = body;

    if (!groupId || !seasonId || !matchId || !userId) {
        res.status(400).send({ error: "A group, season, match, and user are all required to delete a match." });
        return;
    }

    try {
        // Read before the "already deleted" shortcut: a locked ladder should say
        // it's locked rather than report a deletion it would never have allowed.
        const group = await fetchGroup(groupId);
        if (!ladderIsEnabled(group)) {
            res.status(403).send({ error: LADDER_DISABLED_ERROR });
            return;
        }

        const ref = admin.database().ref(LADDER_MATCHES).child(groupId).child(seasonId).child(matchId);
        const existing = (await ref.get()).val();

        if (existing == null) {
            const rows = await ladder.buildStandings(groupId, seasonId);
            res.status(200).send({ data: { result: "already_deleted", standings: { seasonId, rows } } });
            return;
        }

        if (await isSuspended(userId, groupId)) {
            res.status(403).send({ error: "Your account is inactive in this group, so you can't change ladder matches." });
            return;
        }

        if (!canManage(existing, userId, group)) {
            res.status(403).send({ error: "Only a player in this match or a group admin can delete it." });
            return;
        }

        await ref.remove();

        const rows = await ladder.buildStandings(groupId, seasonId);
        res.status(200).send({
            data: {
                result: "deleted",
                matchId,
                standings: { seasonId, rows },
            },
        });
    } catch (e) {
        console.error("deleteLadderMatch error", e);
        res.status(500).send({ error: "We couldn't delete that match. Please try again." });
    }
}

/**
 * POST /v1/disputeLadderMatch
 * body: { matchId, groupId, disputedBy, reason }
 *
 * Puts a reported result on hold. The match stays in the log but carries a
 * `contestation`, and the standings replay skips contested matches (see
 * ladder.js), so the points come back off until it's resolved -- withdrawn by
 * the reporter or the score re-reported.
 */
async function disputeLadderMatch(req, res) {
    const body = req.body || {};
    const { groupId, matchId, disputedBy, reason } = body;

    if (!groupId || !matchId || !disputedBy) {
        res.status(400).send({ error: "A group, a match, and who's contesting it are all required." });
        return;
    }

    try {
        if (!ladderIsEnabled(await fetchGroup(groupId))) {
            res.status(403).send({ error: LADDER_DISABLED_ERROR });
            return;
        }

        if (await isSuspended(disputedBy, groupId)) {
            res.status(403).send({ error: "Your account is inactive in this group, so you can't contest ladder matches." });
            return;
        }

        const found = await findMatch(groupId, matchId);
        if (found == null) {
            res.status(404).send({ error: "We couldn't find that match." });
            return;
        }

        const { ref, seasonId, match } = found;
        // Only a player in the match may contest it -- all four of them in doubles.
        if (!isParticipant(match, disputedBy)) {
            res.status(403).send({ error: "Only a player in this match can contest it." });
            return;
        }

        await ref.child("contestation").set({
            isContested: true,
            dateContested: Date.now(),
            contestedBy: disputedBy,
            reason: typeof reason === "string" && reason.trim() !== "" ? reason : null,
        });

        const rows = await ladder.buildStandings(groupId, seasonId);
        res.status(200).send({
            data: {
                result: "contested",
                standings: { seasonId, rows },
            },
        });
    } catch (e) {
        console.error("disputeLadderMatch error", e);
        res.status(500).send({ error: "We couldn't contest that match. Please try again." });
    }
}

/**
 * POST /v1/withdrawLadderMatch
 * body: { matchId, groupId, userId }
 *
 * Resolves a contested match by taking it out of the log -- a group admin only,
 * since it removes another player's result. Only a match that's actually on hold
 * can be withdrawn; an uncontested one is removed through deleteLadderMatch. The
 * next standings read replays what's left.
 */
async function withdrawLadderMatch(req, res) {
    const body = req.body || {};
    const { groupId, matchId, userId } = body;

    if (!groupId || !matchId || !userId) {
        res.status(400).send({ error: "A group, a match, and who's withdrawing it are all required." });
        return;
    }

    try {
        const group = await fetchGroup(groupId);
        if (!ladderIsEnabled(group)) {
            res.status(403).send({ error: LADDER_DISABLED_ERROR });
            return;
        }
        if (!isAdmin(group, userId)) {
            res.status(403).send({ error: "Only a group admin can withdraw a contested match." });
            return;
        }

        const found = await findMatch(groupId, matchId);
        if (found == null) {
            // Already gone -- report the current board rather than an error.
            res.status(200).send({ data: { result: "already_withdrawn" } });
            return;
        }

        const { ref, seasonId, match } = found;
        if (match.contestation == null || match.contestation.isContested !== true) {
            res.status(400).send({ error: "Only a contested match can be withdrawn." });
            return;
        }

        await ref.remove();

        const rows = await ladder.buildStandings(groupId, seasonId);
        res.status(200).send({
            data: {
                result: "withdrawn",
                matchId,
                standings: { seasonId, rows },
            },
        });
    } catch (e) {
        console.error("withdrawLadderMatch error", e);
        res.status(500).send({ error: "We couldn't withdraw that match. Please try again." });
    }
}

/**
 * POST /v1/setLadderMatchVideo
 * body: { matchId, groupId, userId, videoUrl }
 *
 * Attaches a recording to a match that's already in the log, or replaces the
 * link on one that has one. An empty or absent videoUrl takes the link off.
 *
 * Deliberately a patch of the one field rather than an edit through
 * reportLadderMatch: a video is worth no points, so nothing about the result
 * should move because someone linked a clip -- the score, the contestation and
 * reportedAt all stay as they were, and the standings don't need replaying.
 */
async function setLadderMatchVideo(req, res) {
    const body = req.body || {};
    const { groupId, matchId, userId } = body;

    if (!groupId || !matchId || !userId) {
        res.status(400).send({ error: "A group, a match, and who's adding the video are all required." });
        return;
    }

    const videoUrl = normalizeVideoUrl(body.videoUrl);
    if (videoUrl.error != null) {
        res.status(400).send({ error: videoUrl.error });
        return;
    }

    try {
        const group = await fetchGroup(groupId);
        if (!ladderIsEnabled(group)) {
            res.status(403).send({ error: LADDER_DISABLED_ERROR });
            return;
        }

        if (await isSuspended(userId, groupId)) {
            res.status(403).send({ error: "Your account is inactive in this group, so you can't change ladder matches." });
            return;
        }

        const found = await findMatch(groupId, matchId);
        if (found == null) {
            res.status(404).send({ error: "We couldn't find that match." });
            return;
        }

        const { ref, match } = found;
        // The same rule as editing the score: a player in the match, or an admin.
        if (!canManage(match, userId, group)) {
            res.status(403).send({ error: "Only a player in this match or a group admin can add a video to it." });
            return;
        }

        await ref.child("videoUrl").set(videoUrl.value);
        await ref.child("updatedAt").set(Date.now());

        res.status(200).send({
            data: {
                result: videoUrl.value == null ? "cleared" : "updated",
                matchId,
                videoUrl: videoUrl.value,
            },
        });
    } catch (e) {
        console.error("setLadderMatchVideo error", e);
        res.status(500).send({ error: "We couldn't save that video link. Please try again." });
    }
}

/**
 * Finds a match by id without knowing its season, by scanning the group's
 * seasons. Returns { ref, seasonId, match }, or null when there's no such match.
 * The dispute/withdraw endpoints take only a matchId, so this locates it.
 */
async function findMatch(groupId, matchId) {
    const seasons = (await admin.database().ref(LADDER_MATCHES).child(groupId).get()).val();
    if (seasons == null) return null;
    for (const [seasonId, matches] of Object.entries(seasons)) {
        if (matches != null && Object.prototype.hasOwnProperty.call(matches, matchId)) {
            return {
                seasonId,
                match: matches[matchId],
                ref: admin.database().ref(LADDER_MATCHES).child(groupId).child(seasonId).child(matchId),
            };
        }
    }
    return null;
}

/**
 * Everyone who played in a stored match: two players, or four in doubles.
 */
function participantsOf(match) {
    return [match.reportedBy, match.opponentId, match.partnerId, match.opponentPartnerId]
        .filter((playerId) => playerId != null);
}

function isParticipant(match, userId) {
    return participantsOf(match).includes(userId);
}

/**
 * Who may edit or delete a match: any player in it, or a group admin.
 */
function canManage(match, userId, group) {
    if (isParticipant(match, userId)) return true;
    return isAdmin(group, userId);
}

/**
 * A blank string is the app saying "no partner", not a player id.
 */
function emptyToNull(value) {
    return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * A player's display name for an error message, e.g. "Sue C.". Falls back to
 * something readable rather than an id when the user record is gone.
 */
async function playerName(playerId) {
    const snap = await admin.database().ref(USERS).child(playerId).child("name").get();
    const fullName = snap.val();
    return fullName ? utilities.shortenedName(fullName) : "That player";
}

/**
 * One partnership, written so the two orderings of a pair are the same key.
 */
function partnershipKey(a, b) {
    return [a, b].sort().join("|");
}

/**
 * The partnerships a stored match used up: one per team, and none at all for a
 * singles match.
 */
function partnershipsIn(match) {
    if (match?.partnerId == null || match?.opponentPartnerId == null) return [];
    return [
        partnershipKey(match.reportedBy, match.partnerId),
        partnershipKey(match.opponentId, match.opponentPartnerId),
    ];
}

/**
 * How many times one pair may partner in this season. Set per season so a group
 * can decide how much the same two players may stick together; seasons that
 * predate doubles fall back to the default.
 */
function partnerRepeatLimit(season) {
    const limit = season?.maxPartnerRepeats;
    return Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_MAX_PARTNER_REPEATS;
}

/**
 * Checks both proposed partnerships against the season's limit.
 *
 * Every doubles match already in the log counts, contested ones included: a
 * contest is temporary and puts points on hold rather than undoing the match,
 * and resolving one by withdrawing it deletes the record, which frees the slot
 * back up. `excludeMatchId` leaves the match being edited out of its own count.
 *
 * @return {Promise<string|null>} An error for the reporter, or null when both
 *         pairs still have a match left in them.
 */
async function partnershipLimitError({ groupId, seasonId, group, reportedBy, pairs, excludeMatchId }) {
    const season = await ladder.resolveSeason(groupId, seasonId, group);
    const limit = partnerRepeatLimit(season);

    const snap = await admin.database().ref(LADDER_MATCHES).child(groupId).child(seasonId).get();
    const existing = Object.values(snap.val() ?? {})
        .filter((match) => match?.id !== excludeMatchId);

    const played = {};
    existing.forEach((match) => {
        partnershipsIn(match).forEach((key) => {
            played[key] = (played[key] ?? 0) + 1;
        });
    });

    for (const [a, b] of pairs) {
        if ((played[partnershipKey(a, b)] ?? 0) < limit) continue;

        const times = `${limit} ${limit === 1 ? "time" : "times"}`;
        if (a === reportedBy || b === reportedBy) {
            const partner = await playerName(a === reportedBy ? b : a);
            return `You and ${partner} have already partnered ${times} this season, which is all this ladder allows. Play with someone else.`;
        }
        const [first, second] = await Promise.all([playerName(a), playerName(b)]);
        return `${first} and ${second} have already partnered ${times} this season, which is all this ladder allows.`;
    }

    return null;
}

/**
 * The two players a stored singles match put against each other, or null when
 * it is doubles -- the singles limit counts meetings, and a doubles match isn't
 * one. Two players who keep meeting across a doubles net are governed by the
 * partnership limit instead.
 */
function singlesPairIn(match) {
    if (match?.partnerId != null || match?.opponentPartnerId != null) return null;
    if (match?.reportedBy == null || match?.opponentId == null) return null;
    return partnershipKey(match.reportedBy, match.opponentId);
}

/**
 * How many singles matches the same two players may report against each other
 * in this season, or null when the season doesn't limit it.
 *
 * Unset is no limit: every season created before the setting existed carries
 * nothing, and a cap nobody asked for shouldn't start rejecting results in a
 * season already under way. A stored zero or negative is nobody's cap either.
 */
function singlesPerOpponentLimit(season) {
    const limit = season?.singlesMatchesAllowedPerOpponent;
    return Number.isInteger(limit) && limit > 0 ? limit : null;
}

/**
 * Whether bringing the balls is worth anything in this season.
 *
 * Unset is on: the question has been asked and awarded since before it could be
 * switched off, and reading those seasons as "off" would drop an award their
 * players have been earning. Only an explicit false turns it off, which is what
 * the app writes when a group switches it off.
 */
function ballPointsAllowed(season) {
    return season?.pointForNewBalls !== false;
}

/**
 * Checks the two players of a proposed singles match against the season's
 * limit on how often they may meet.
 *
 * Counted the same way partnerships are: every singles match already in the log
 * counts, contested ones included, and `excludeMatchId` leaves the match being
 * edited out of its own count.
 *
 * @return {Promise<string|null>} An error for the reporter, or null when the
 *         season doesn't limit meetings or these two still have one left.
 */
async function singlesLimitError({ groupId, seasonId, group, reportedBy, opponentId, excludeMatchId }) {
    const season = await ladder.resolveSeason(groupId, seasonId, group);
    const limit = singlesPerOpponentLimit(season);
    if (limit == null) return null;

    const snap = await admin.database().ref(LADDER_MATCHES).child(groupId).child(seasonId).get();
    const pair = partnershipKey(reportedBy, opponentId);
    const played = Object.values(snap.val() ?? {})
        .filter((match) => match?.id !== excludeMatchId)
        .filter((match) => singlesPairIn(match) === pair)
        .length;

    if (played < limit) return null;

    const times = `${limit} ${limit === 1 ? "time" : "times"}`;
    const opponent = await playerName(opponentId);
    return `You and ${opponent} have already played ${times} this season, which is all this ladder allows. Play someone else.`;
}

/**
 * Whether we've switched ladder play on for this group. Absent means off, so
 * every group starts with the ladder locked until the flag is set by hand.
 */
function ladderIsEnabled(group) {
    return group?.ladderEnabled === true;
}

/**
 * The group record, or null when there's no such group.
 */
async function fetchGroup(groupId) {
    return (await admin.database().ref(GROUPS).child(groupId).get()).val();
}

/**
 * Whether userId is a group admin. Admins live at groups-v2/{groupId}/admins.
 */
function isAdmin(group, userId) {
    const admins = group?.admins;
    return admins != null && Object.values(admins).includes(userId);
}

/**
 * Membership lives on the user, not the group: approvedNumbers/{uid}/groups.
 */
async function isGroupMember(playerId, groupId) {
    const snap = await admin.database().ref(USERS).child(playerId).child("groups").get();
    const groups = snap.val();
    if (groups == null) return false;
    return Object.values(groups).includes(groupId);
}

/**
 * Whether an admin has suspended this player in the group. The flag lives on the
 * member ranking: member_rankings/{groupId}/{playerId}/suspended, set by
 * modifyGroupMember. Absent means not suspended.
 */
async function isSuspended(playerId, groupId) {
    const snap = await admin.database().ref(MEMBER_RANKINGS).child(groupId).child(playerId).child("suspended").get();
    return snap.val() === true;
}

/**
 * Rejects scores that can't have happened, so the ladder never scores a match
 * that wasn't played out. Returns an error string, or null when the sets are fine.
 *
 * A set is valid when it is one of:
 *   - 6-0 .. 6-4        won by two clear games
 *   - 7-5, 7-6          the extended set and its tiebreak
 *   - a tiebreak set    (isTiebreak) won by 7+ with a 2 point margin -- covers
 *                       both the 7-point and 10-point conventions
 */
function validateSets(sets) {
    if (!Array.isArray(sets) || sets.length === 0) {
        return "A match needs at least one set.";
    }
    if (sets.length > MAX_SETS) {
        return `A match can't have more than ${MAX_SETS} sets.`;
    }

    for (let i = 0; i < sets.length; i++) {
        const set = sets[i];
        const reporterGames = set?.reporterGames;
        const opponentGames = set?.opponentGames;

        if (!Number.isInteger(reporterGames) || !Number.isInteger(opponentGames) ||
            reporterGames < 0 || opponentGames < 0) {
            return `Set ${i + 1} needs a score for both players.`;
        }

        const high = Math.max(reporterGames, opponentGames);
        const low = Math.min(reporterGames, opponentGames);
        const label = `${reporterGames}-${opponentGames} isn't a completed set`;

        if (set.isTiebreak === true) {
            if (high < 7 || high - low < 2) {
                return `Set ${i + 1}: ${label}. A tiebreak is won by two points.`;
            }
            continue;
        }

        const isStandard = high === 6 && low <= 4;
        const isExtended = high === 7 && (low === 5 || low === 6);
        if (!isStandard && !isExtended) {
            return `Set ${i + 1}: ${label}.`;
        }
    }

    return null;
}

/**
 * Checks and normalizes the ball answers the app sends alongside a score, so
 * only a complete, self-consistent answer ever reaches the scorer.
 *
 * Returns { value } with the record to store, or { error } with a message for
 * the reporter. `value` is null when there is nothing to store: a client older
 * than the question doesn't send the field at all, and a match without answers
 * simply gets no adjustment (see ladder_scoring.ballAdjustment).
 *
 * @param {*} balls               The raw `balls` field off the request body.
 * @param {Array<string>} players Everyone in the match -- two, or four in
 *                                doubles. "Who brought balls?" names one of them.
 * @return {{value:object|null}|{error:string}}
 */
function normalizeBalls(balls, players) {
    if (balls == null) return { value: null };
    if (typeof balls !== "object") {
        return { error: "We couldn't read the ball answers for this match." };
    }

    const { bothBrought, winnerKeptNewCan, broughtBy } = balls;
    // Unanswered, not half-answered: nothing to score, and nothing to complain about.
    if (bothBrought == null) return { value: null };
    if (typeof bothBrought !== "boolean") {
        return { error: "Say whether both players brought balls." };
    }

    if (bothBrought) {
        if (typeof winnerKeptNewCan !== "boolean") {
            return { error: "Say whether the winner kept the new can of balls." };
        }
        return { value: { bothBrought: true, winnerKeptNewCan, broughtBy: null } };
    }

    if (!players.includes(broughtBy)) {
        return { error: "Say which player brought balls." };
    }
    return { value: { bothBrought: false, winnerKeptNewCan: null, broughtBy } };
}

// A link longer than this isn't a share URL, it's someone pasting a document.
const MAX_VIDEO_URL_LENGTH = 2048;

/**
 * Checks and normalizes the optional link to a recording of the match, so the
 * app can put a "watch" button behind it without re-checking what it stored.
 *
 * Returns { value } with the link to store -- null when there is none, which is
 * the usual case and never an error -- or { error } with a message for the
 * reporter. A link that was typed but can't be opened is worth stopping for: a
 * dead button is harder to notice later than a missing one, and the reporter is
 * the only person who still has the real link to hand.
 *
 * @param {*} videoUrl   The raw `videoUrl` field off the request body.
 * @return {{value:string|null}|{error:string}}
 */
function normalizeVideoUrl(videoUrl) {
    if (videoUrl == null) return { value: null };
    if (typeof videoUrl !== "string") {
        return { error: "We couldn't read the video link for this match." };
    }

    const trimmed = videoUrl.trim();
    if (trimmed === "") return { value: null };
    if (trimmed.length > MAX_VIDEO_URL_LENGTH) {
        return { error: "That video link is too long. Use a share link instead." };
    }

    let parsed;
    try {
        // Share sheets hand over a full URL; a link typed by hand usually isn't.
        parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    } catch {
        return { error: "That doesn't look like a link. Paste the full video address." };
    }
    // Only what a phone can open in a browser, and only a host that could exist.
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { error: "That doesn't look like a link. Paste the full video address." };
    }
    if (!parsed.hostname.includes(".")) {
        return { error: "That doesn't look like a link. Paste the full video address." };
    }
    return { value: parsed.toString() };
}

/**
 * Totals the sets and decides the match.
 *
 * `winnerIsReporter` is null when the sets are level -- an unfinished match that
 * the caller must reject rather than score.
 */
function summarizeSets(sets) {
    let reporterSets = 0;
    let opponentSets = 0;
    let reporterGames = 0;
    let opponentGames = 0;

    const normalized = sets.map((set) => {
        if (set.reporterGames > set.opponentGames) reporterSets++;
        else opponentSets++;
        reporterGames += set.reporterGames;
        opponentGames += set.opponentGames;
        return {
            reporterGames: set.reporterGames,
            opponentGames: set.opponentGames,
            isTiebreak: set.isTiebreak === true,
        };
    });

    return {
        sets: normalized,
        reporterSets,
        opponentSets,
        reporterGames,
        opponentGames,
        winnerIsReporter: reporterSets === opponentSets ? null : reporterSets > opponentSets,
    };
}
