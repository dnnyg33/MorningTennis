const admin = require("firebase-admin");
const scoring = require("./ladder_scoring.js");
const utilities = require("./utilities.js");

module.exports.ladderStandings = ladderStandings;
module.exports.buildStandings = buildStandings;
module.exports.ladderMatchPoints = ladderMatchPoints;
module.exports.ladderSeasonPoints = ladderSeasonPoints;
module.exports.matchAward = matchAward;
module.exports.seasonAwards = seasonAwards;
module.exports.replayMatches = replayMatches;
module.exports.resolveSeason = resolveSeason;

// Realtime Database paths.
const LADDER_MATCHES = "ladder_matches"; // ladder_matches/{groupId}/{seasonId}/{matchId}
const LADDER_SEASONS = "ladder_seasons"; // ladder_seasons/{groupId}/{seasonId} -- season archive
const GROUPS = "groups-v2";
const USERS = "approvedNumbers";

/**
 * ============================ HOW STANDINGS WORK ============================
 * Standings are a PURE FUNCTION of the match log. Nothing is stored
 * incrementally: every call to buildStandings replays every confirmed match for
 * the season, in chronological order, from zero.
 *
 * This is deliberate. A match's rank-distance points depend on where the two
 * players sat at the moment they played, so editing or deleting one match
 * changes the correct score of every match that came after it. Only a full
 * replay can honour that. Reporting, editing and deleting a match therefore only
 * ever write to the match log -- they never touch a running total, because there
 * is no running total to get out of sync.
 * ==========================================================================
 */

/**
 * Tie handling.
 *
 * "shared": players level on points share a rank (1, 1, 3). Rows are still
 *           emitted in a deterministic order using the tiebreakers below, so
 *           the client's array order never jitters between calls.
 * "strict": tiebreakers fully resolve the order and every player gets a
 *           distinct rank (1, 2, 3).
 */
const TIE_POLICY = "shared";

/**
 * Deterministic ordering. Applied in sequence until one differentiates.
 * Points first (that is the ladder); the rest only exist so identical
 * point totals don't shuffle between requests.
 */
function compareRows(a, b) {
    if (b.points !== a.points) return b.points - a.points;
    const aDiff = (a.gamesWon || 0) - (a.gamesLost || 0);
    const bDiff = (b.gamesWon || 0) - (b.gamesLost || 0);
    if (bDiff !== aDiff) return bDiff - aDiff;
    if ((b.wins || 0) !== (a.wins || 0)) return (b.wins || 0) - (a.wins || 0);
    if ((a.losses || 0) !== (b.losses || 0)) return (a.losses || 0) - (b.losses || 0);
    // Last resort: stable, arbitrary, but never random.
    return String(a.playerId).localeCompare(String(b.playerId));
}

/**
 * POST /v1/ladderStandings
 * body: { groupId, seasonId }
 *
 * Read-only. Replays the season's match log and returns the ranked rows.
 */
async function ladderStandings(req, res) {
    const body = req.body || {};
    const { groupId, seasonId } = body;

    if (!groupId || !seasonId) {
        res.status(400).send({ error: "A group and a ladder season are required to load standings." });
        return;
    }

    try {
        const groupSnap = await admin.database().ref(GROUPS).child(groupId).get();
        const group = groupSnap.val();
        if (group == null) {
            res.status(404).send({ error: "We couldn't find that group." });
            return;
        }

        const season = await resolveSeason(groupId, seasonId, group);
        if (season == null) {
            res.status(404).send({
                error: "We couldn't find that ladder season for this group.",
            });
            return;
        }

        const rows = await buildStandings(groupId, seasonId);

        res.status(200).send({
            data: {
                result: "success",
                standings: { seasonId, rows },
            },
        });
    } catch (e) {
        console.error("ladderStandings error", e);
        res.status(500).send({ error: "We couldn't load the ladder standings. Please try again." });
    }
}

/**
 * POST /v1/ladderMatchPoints
 * body: { groupId, seasonId, matchId }
 *
 * Read-only. What one match paid each player, for the match detail screen.
 *
 * The answer comes from a full replay for the same reason standings do: a
 * match's rank-distance points depend on where the two players sat when they
 * played it, so an edit to an earlier match changes it. Nothing is stored, and
 * this never disagrees with the standings it was replayed alongside.
 *
 * `award` is null when the match earned nothing to report -- it is contested and
 * on hold, or it isn't in this season's log at all. The app says which.
 */
async function ladderMatchPoints(req, res) {
    const body = req.body || {};
    const { groupId, seasonId, matchId } = body;

    if (!groupId || !seasonId || !matchId) {
        res.status(400).send({ error: "A group, a ladder season, and a match are required to load points." });
        return;
    }

    try {
        const award = await matchAward(groupId, seasonId, matchId);
        res.status(200).send({
            data: {
                result: "success",
                award,
            },
        });
    } catch (e) {
        console.error("ladderMatchPoints error", e);
        res.status(500).send({ error: "We couldn't load the points for this match. Please try again." });
    }
}

/**
 * What one match paid each player, or null when the replay didn't score it.
 *
 * @return {Promise<object|null>}
 */
async function matchAward(groupId, seasonId, matchId) {
    const matches = await loadMatches(groupId, seasonId);
    if (matches.length === 0) return null;
    return replayMatches(matches).awards[matchId] ?? null;
}

/**
 * POST /v1/ladderSeasonPoints
 * body: { groupId, seasonId }
 *
 * Read-only. What every match in the season paid, keyed by match id -- the same
 * awards [ladderMatchPoints] returns one of, for screens that list matches
 * rather than open one.
 *
 * One replay answers for the whole log, so asking here once is cheaper than
 * asking ladderMatchPoints per row: that endpoint replays the season to keep a
 * single entry and throws the rest away.
 *
 * Matches the replay didn't score are simply absent, so a caller reads a missing
 * key the same way it reads a null award: contested and on hold, or not in this
 * season's log.
 */
async function ladderSeasonPoints(req, res) {
    const body = req.body || {};
    const { groupId, seasonId } = body;

    if (!groupId || !seasonId) {
        res.status(400).send({ error: "A group and a ladder season are required to load points." });
        return;
    }

    try {
        const awards = await seasonAwards(groupId, seasonId);
        res.status(200).send({
            data: {
                result: "success",
                awards,
            },
        });
    } catch (e) {
        console.error("ladderSeasonPoints error", e);
        res.status(500).send({ error: "We couldn't load the points for this season. Please try again." });
    }
}

/**
 * What every scored match in the season paid, keyed by match id. Empty when the
 * season has no matches to replay.
 *
 * @return {Promise<object>}
 */
async function seasonAwards(groupId, seasonId) {
    const matches = await loadMatches(groupId, seasonId);
    if (matches.length === 0) return {};
    return replayMatches(matches).awards;
}

/**
 * Confirms seasonId belongs to this group, and returns the season object.
 *
 * Accepts a season if either it is the group's current ladderSeason, or it is
 * archived under ladder_seasons/{groupId}/{seasonId}. Seeing an active season
 * archives it as a side effect, so it stays resolvable after it ends. Falls back
 * to the match log so a season with played matches always resolves. Returns null
 * when the season is unknown or belongs to another group.
 */
async function resolveSeason(groupId, seasonId, group) {
    const current = group?.ladderSeason;
    if (current != null && current.id === seasonId) {
        // Archive (or refresh) so this season outlives the group's current field.
        // The rules travel with it: editing a match after the season ended is
        // still judged by the limits that season was played under.
        await admin.database().ref(LADDER_SEASONS).child(groupId).child(seasonId).update({
            id: current.id,
            name: current.name ?? null,
            startTimestamp: current.startTimestamp ?? null,
            endTimestamp: current.endTimestamp ?? null,
            allowDoubles: current.allowDoubles ?? null,
            maxPartnerRepeats: current.maxPartnerRepeats ?? null,
            singlesMatchesAllowedPerOpponent: current.singlesMatchesAllowedPerOpponent ?? null,
            pointForNewBalls: current.pointForNewBalls ?? null,
        });
        return current;
    }

    const archivedSnap = await admin.database().ref(LADDER_SEASONS).child(groupId).child(seasonId).get();
    if (archivedSnap.exists()) {
        return archivedSnap.val();
    }

    // Fall back to the match log: a season with played matches but no archive
    // entry is still a real season.
    const matchesSnap = await admin.database().ref(LADDER_MATCHES).child(groupId).child(seasonId).get();
    if (matchesSnap.exists()) {
        return { id: seasonId };
    }

    return null;
}

/**
 * Builds the sorted, ranked rows for one season by replaying its match log.
 *
 * Returns [] for a season with no matches (never null, never an error).
 */
async function buildStandings(groupId, seasonId) {
    const matches = await loadMatches(groupId, seasonId);
    if (matches.length === 0) return [];

    const { tallies, previousRanks } = replayMatches(matches);
    const finalRanks = rankMap(tallies);

    const entries = Object.entries(tallies).map(([playerId, tally]) => ({
        playerId,
        ...tally,
        rank: finalRanks[playerId],
    }));
    entries.sort(compareRows);

    const names = await resolveNames(entries);

    return entries.map((entry) => ({
        playerId: entry.playerId,
        name: names[entry.playerId],
        rank: entry.rank,
        points: Math.round(entry.points),
        // Places gained (+) or lost (-) as a result of the season's most recent
        // match. previousRanks is the ranking as it stood just before that match,
        // so opening the tab twice shows the same arrows. A player who wasn't
        // ranked before that match (0 or 1 total matches) shows no movement.
        movement: previousRanks[entry.playerId] == null
            ? 0
            : previousRanks[entry.playerId] - entry.rank,
    }));
}

/**
 * Reads the season's matches, chronologically ordered.
 *
 * Order is (timestamp, reportedAt, id) so the replay is deterministic and a late
 * edit that keeps the played-at time doesn't reshuffle history.
 */
async function loadMatches(groupId, seasonId) {
    const snap = await admin.database().ref(LADDER_MATCHES).child(groupId).child(seasonId).get();
    const val = snap.val();
    if (val == null) return [];
    // A contested match is on hold: it stays in the log but its points come off
    // until it's resolved, so the replay leaves it out.
    return Object.values(val)
        .filter((match) => match?.contestation?.isContested !== true)
        .sort(compareMatches);
}

function compareMatches(a, b) {
    const at = a.timestamp ?? a.reportedAt ?? 0;
    const bt = b.timestamp ?? b.reportedAt ?? 0;
    if (at !== bt) return at - bt;
    const ar = a.reportedAt ?? 0;
    const br = b.reportedAt ?? 0;
    if (ar !== br) return ar - br;
    return String(a.id).localeCompare(String(b.id));
}

/**
 * Replays matches into per-player tallies, in order.
 *
 * Each match is scored against the ranking as it stood BEFORE that match, then
 * its points are folded in -- so a later match always sees the effect of every
 * earlier one. Also captures the ranking just before the final match, which is
 * what `movement` is measured against.
 *
 * `awards` is what each match paid the two players, keyed by match id. It is a
 * by-product of the replay rather than anything stored: the same match is worth
 * a different number of points once an earlier one is edited, so the only honest
 * answer to "what did this match pay?" comes from replaying the log.
 *
 * @return {{ tallies: object, previousRanks: object, awards: object }}
 */
function replayMatches(matches) {
    const tallies = {}; // playerId -> { points, wins, losses, gamesWon, gamesLost }
    const awards = {}; // matchId -> { winnerId, loserId, winnerPoints, loserPoints, ... }
    let previousRanks = {};

    matches.forEach((match, index) => {
        const ranksBefore = rankMap(tallies);
        if (index === matches.length - 1) {
            previousRanks = ranksBefore;
        }
        const award = applyMatch(tallies, match, ranksBefore);
        if (award != null && match.id != null) {
            awards[match.id] = award;
        }
    });

    return { tallies, previousRanks, awards };
}

function emptyTally() {
    return { points: 0, wins: 0, losses: 0, gamesWon: 0, gamesLost: 0 };
}

/**
 * The players on each side of a match, as arrays.
 *
 * Singles matches -- every match reported before doubles existed, and every
 * singles match since -- carry a single winnerId/loserId. Doubles matches carry
 * winnerIds/loserIds with two players each. Reading both shapes here is what
 * lets the replay treat a season as one log rather than two.
 *
 * @return {{winnerIds:Array<string>, loserIds:Array<string>}|null} Null when the
 *         record names no sides at all and can't be scored.
 */
function matchSides(match) {
    const winnerIds = Array.isArray(match.winnerIds)
        ? match.winnerIds.filter((id) => id != null)
        : (match.winnerId != null ? [match.winnerId] : []);
    const loserIds = Array.isArray(match.loserIds)
        ? match.loserIds.filter((id) => id != null)
        : (match.loserId != null ? [match.loserId] : []);

    if (winnerIds.length === 0 || loserIds.length === 0) return null;
    return { winnerIds, loserIds };
}

/**
 * Folds one match into the tallies, scoring it against `ranksBefore`.
 *
 * A player with no tally yet is unranked; we place them just below everyone
 * ranked (playerCount + 1), so the first match of a season -- every player
 * unranked -- is pure base points (zero rank gap, zero distance).
 *
 * Singles and doubles fold in the same way: each side's games go on every player
 * who was on it, and each player takes the points the scorer worked out for
 * them. Only the formula differs -- see ladder_scoring.
 *
 * @return {object|null} What this match paid each player, or null if it was
 *         skipped. See [replayMatches].
 */
function applyMatch(tallies, match, ranksBefore) {
    const sides = matchSides(match);
    if (sides == null) return null; // skip malformed records
    const { winnerIds, loserIds } = sides;

    const unrankedRank = Object.keys(tallies).length + 1;
    const rankOf = (playerId) => ranksBefore[playerId] ?? unrankedRank;

    // Re-express the stored (reporter-perspective) sets from the winning side,
    // so the scorer's loserGames really are the losing side's games.
    const winnerIsReporter = winnerIds.includes(match.reportedBy);
    const sets = (match.sets || []).map((set) => ({
        winnerGames: winnerIsReporter ? set.reporterGames : set.opponentGames,
        loserGames: winnerIsReporter ? set.opponentGames : set.reporterGames,
        isTiebreak: set.isTiebreak === true,
    }));
    const winnerGames = sets.reduce((n, s) => n + s.winnerGames, 0);
    const loserGames = sets.reduce((n, s) => n + s.loserGames, 0);

    const isDoubles = winnerIds.length > 1 || loserIds.length > 1;
    const scored = isDoubles
        ? scoring.scoreDoublesMatch({
            winners: winnerIds.map((id) => ({ id, rank: rankOf(id) })),
            losers: loserIds.map((id) => ({ id, rank: rankOf(id) })),
            sets,
            balls: match.balls ?? null,
        })
        : singlesAsPlayers(scoring.scoreMatch({
            winnerRank: rankOf(winnerIds[0]),
            loserRank: rankOf(loserIds[0]),
            sets,
            // Stored answers name a player by id, so the scorer needs both ids
            // to tell whose side the balls bonus falls on.
            balls: match.balls ?? null,
            winnerId: winnerIds[0],
            loserId: loserIds[0],
        }), winnerIds[0], loserIds[0]);

    scored.players.forEach((player) => {
        const tally = (tallies[player.playerId] ??= emptyTally());
        tally.points += player.points;
        if (player.won) {
            tally.wins += 1;
            tally.gamesWon += winnerGames;
            tally.gamesLost += loserGames;
        } else {
            tally.losses += 1;
            tally.gamesWon += loserGames;
            tally.gamesLost += winnerGames;
        }
    });

    const winner = scored.players.find((player) => player.won);
    const loser = scored.players.find((player) => !player.won);

    return {
        // The whole award, player by player. Doubles has four rows; singles has
        // two, so one shape explains every match.
        players: scored.players.map((player) => ({
            playerId: player.playerId,
            won: player.won,
            points: Math.round(player.points),
            base: player.base,
            distanceAdjustment: player.distanceAdjustment,
            ballAdjustment: player.ballAdjustment,
        })),
        // The singles-shaped fields an app that predates doubles reads. On a
        // doubles match they describe the two players it already knows about --
        // the reporter and the opponent they named -- so an old client shows a
        // true, if partial, account of the match rather than failing on it.
        ...legacyAward(match, scored, winner, loser),
        formulaVersion: scored.formulaVersion,
    };
}

/**
 * Re-expresses a singles award as the per-player rows doubles produces, so the
 * replay only has one shape to fold and report.
 */
function singlesAsPlayers(scored, winnerId, loserId) {
    return {
        players: [
            {
                playerId: winnerId,
                won: true,
                base: scored.winnerBase,
                distanceAdjustment: scored.distanceAdjustment,
                ballAdjustment: scored.ballAdjustment.winner,
                points: scored.winnerPoints,
            },
            {
                playerId: loserId,
                won: false,
                base: scored.loserBase,
                distanceAdjustment: 0,
                ballAdjustment: scored.ballAdjustment.loser,
                points: scored.loserPoints,
            },
        ],
        winnerBase: scored.winnerBase,
        loserBase: scored.loserBase,
        formulaVersion: scored.formulaVersion,
    };
}

/**
 * The pre-doubles award fields: one winner, one loser, and their points.
 *
 * For a doubles match those two are the reporter and the opponent they named --
 * the pair an older app understands the match to have been between -- so the
 * numbers it shows are that player's real award, never an invented one.
 */
function legacyAward(match, scored, winner, loser) {
    const byId = (playerId) => scored.players.find((player) => player.playerId === playerId);
    // One of these two is on each side of the match, whichever way it went.
    const named = [byId(match.reportedBy), byId(match.opponentId)];

    const legacyWinner = named.find((player) => player?.won === true) ?? winner;
    const legacyLoser = named.find((player) => player?.won === false) ?? loser;

    return {
        winnerId: legacyWinner.playerId,
        loserId: legacyLoser.playerId,
        winnerPoints: Math.round(legacyWinner.points),
        loserPoints: Math.round(legacyLoser.points),
        winnerBase: legacyWinner.base,
        loserBase: legacyLoser.base,
        distanceAdjustment: legacyWinner.distanceAdjustment,
        ballAdjustment: {
            winner: legacyWinner.ballAdjustment,
            loser: legacyLoser.ballAdjustment,
        },
    };
}

/**
 * Maps each player in `tallies` to a 1-based rank, using the same ordering and
 * tie policy the standings are displayed with.
 */
function rankMap(tallies) {
    const entries = Object.entries(tallies).map(([playerId, tally]) => ({ playerId, ...tally }));
    entries.sort(compareRows);
    assignRanks(entries);
    const map = {};
    entries.forEach((entry) => { map[entry.playerId] = entry.rank; });
    return map;
}

/**
 * Assigns a 1-based `rank` to each entry, in place. Expects entries already
 * sorted by compareRows.
 */
function assignRanks(entries) {
    entries.forEach((entry, index) => {
        if (TIE_POLICY === "shared" && index > 0 && entry.points === entries[index - 1].points) {
            // Level on points: share the rank above (1, 1, 3).
            entry.rank = entries[index - 1].rank;
        } else {
            entry.rank = index + 1;
        }
    });
}

/**
 * Display names, already formatted ("Brad T.") -- the client does no formatting.
 * Falls back to something readable when a user record is gone.
 */
async function resolveNames(entries) {
    const names = {};
    await Promise.all(entries.map(async (entry) => {
        if (entry.name) {
            names[entry.playerId] = entry.name;
            return;
        }
        const snap = await admin.database().ref(USERS).child(entry.playerId).child("name").get();
        const fullName = snap.val();
        names[entry.playerId] = fullName ? utilities.shortenedName(fullName) : "Unknown player";
    }));
    return names;
}
