const functions = require("firebase-functions");
const admin = require("firebase-admin");
const utilities = require('./utilities.js')
const notifications = require('./notifications.js')
const utr = require('./utr_updates.js')

module.exports.processLateSubmission = processLateSubmission;
module.exports.createUser = createUser;
module.exports.joinGroupRequest = joinGroupRequest;
module.exports.toggleAdmin = toggleAdmin;
module.exports.approveJoinRequest = approveJoinRequest;
module.exports.approveSetRequest = approveSetRequest;
module.exports.modifyGroupMember = modifyGroupMember;
module.exports.inviteUserToGroup = inviteUserToGroup;
module.exports.deleteAccount = deleteAccount;
module.exports.deleteGroup = deleteGroup;
module.exports.createGroup = createGroup;
module.exports.logout = logout;
module.exports.removePlayerFromGroup = removePlayerFromGroup;
//exported for testing: the group limit is the paywall, so it's worth asserting on
module.exports.hasActiveProSubscription = hasActiveProSubscription;
module.exports.proSubscriptionRequiredToJoin = proSubscriptionRequiredToJoin;


/**
 * Whether a group holds new members as inactive. The flag lives on the group:
 * groups-v2/{groupId}/suspendOnJoin, set by admins in group settings. Absent
 * means new members join active.
 */
async function groupSuspendsOnJoin(groupId) {
    const snapshot = await admin.database().ref("groups-v2").child(groupId).child("suspendOnJoin").get();
    return snapshot.val() === true;
}

/**
 * How many groups an account without Pro can belong to. Being in a second group
 * is one of the things Pro is sold on, so the count is checked here rather than
 * only in the app — a client that skips the question would otherwise be taken
 * at its word.
 */
const FREE_GROUP_LIMIT = 1;

/** What every path answers with when the limit is what stopped the join. */
const SUBSCRIPTION_REQUIRED = "A Pro subscription is required to be in more than one group.";

/**
 * The groups a user belongs to. The list is written as an array, but Firebase
 * hands a sparse one back as an object, so both shapes are flattened here.
 */
async function groupIdsForUser(userId) {
    const snapshot = await admin.database().ref("approvedNumbers").child(userId).child("groups").get();
    return Object.values(snapshot.val() ?? {}).filter((groupId) => groupId != null);
}

/**
 * Whether the user is holding a Pro subscription that hasn't run out.
 *
 * subscriptions/ collects one pushed record per purchase and per renewal the
 * app has noticed, so a long-standing subscriber has several — any one of them
 * reaching into the future is enough.
 *
 * The records are written by the app, so this stops a client that simply
 * doesn't ask rather than a forged record; moving the question to RevenueCat's
 * API would close that, and this is the one place that would have to change.
 */
async function hasActiveProSubscription(userId) {
    const snapshot = await admin.database().ref("subscriptions").get();
    return Object.values(snapshot.val() ?? {}).some((subscription) => {
        if (subscription == null || subscription.userId != userId) {
            return false;
        }
        const expires = new Date(subscription.dateExpires).getTime();
        //a date that won't parse is treated as no subscription, not as a free pass
        return !isNaN(expires) && expires > Date.now();
    });
}

/**
 * Whether joining groupId would put userId past [FREE_GROUP_LIMIT] with no
 * subscription to cover it.
 *
 * Someone who is already in the group is never stopped — their caller has its
 * own "already in group" answer — and neither is anyone who is already over the
 * limit from before it existed, so long as they aren't adding to the pile.
 */
async function proSubscriptionRequiredToJoin(userId, groupId) {
    const groupIds = await groupIdsForUser(userId);
    if (groupIds.includes(groupId) || groupIds.length < FREE_GROUP_LIMIT) {
        return false;
    }
    return !(await hasActiveProSubscription(userId));
}

/**
 * When a user signs up to the app, this function is called to create a user object in the database.
 * This function is also called when a user starts the app to update their firebase tokens
 * @param phoneNumber - the user's phone number (optional and can replace the email as the unique identifier)
 * @param name - the user's name
 * @param firebaseId - the user's firebase id
 * @param email - the user's email (optional and can replace the phone number as the unique identifier)
 * @param tokens - the user's firebase tokens
 */
function createUser(req, res) {
    const body = req.body
    console.log("body: " + JSON.stringify(body))
    if (body.firebaseId == null || body.name == null || (body.phoneNumber == null && body.email == null)) {
        res.status(400).send({ "result": "failure", "reason": "firebaseId, name and either phoneNumber or email are required" })
        return;
    }
    //check for existing user with id as phone number
    //if none, query all objects to see if email is in any user objects
    admin.database().ref("approvedNumbers").once('value', async (snapshot) => {
        //loop results
        const allUsers = snapshot.val();
        for (const [key, serverUser] of Object.entries(allUsers)) {
            if ((body.phoneNumber != null && body.phoneNumber == serverUser.phoneNumber) ||
                (body.email != null && body.email == serverUser.email)) {
                //if found existing user, update tokens and last visited and return
                if (body.tokens != null) {
                    serverUser.tokens = Object.assign(serverUser.tokens ?? {}, body.tokens);
                }
                //create new human readable UTC date timestamp
                serverUser.lastVisited = new Date().toLocaleString('en-US', { timeZone: 'America/Denver' });
                serverUser.firebaseId = key;
                serverUser.appVersion = body.appVersion;
                serverUser.name = body.name; //update name in case it was changed
                //update location if provided, otherwise keep whatever is already stored
                serverUser.location = body.location ?? serverUser.location ?? null;
                //birthday is stored as "MM-DD" (no year); keep existing if not provided
                serverUser.birthday = body.birthday ?? serverUser.birthday ?? null;
                console.log('body.name: ' + body.name)
                console.log('server.name: ' + serverUser.name)
                console.log("serverUser: " + JSON.stringify(serverUser))
                console.log("key: " + key)
                admin.database().ref("approvedNumbers").child(key).update(serverUser);
                res.status(200).send(serverUser);
                return;
            }
        }
        //check invitedUsers table and add any outstanding groups
        let invitedUserSnapshot = await admin.database().ref("invitedUsers").once('value', (snapshot) => {
            const invitedUsers = snapshot.val();
            return invitedUsers;
        });
        let preExistingGroups = []
        if (invitedUserSnapshot.val() != null) {
            const data = invitedUserSnapshot.val()
            for (const [key, invitedUser] of Object.entries(data)) {
                if (key == body.phoneNumber) {
                    for (const [pushKey, invite] of Object.entries(invitedUser)) {
                        console.log("invite: " + JSON.stringify(invite))
                        //add all groups distinctly
                        preExistingGroups = preExistingGroups.includes(invite.group) ? preExistingGroups : [...preExistingGroups, invite.group]
                    }
                }
            }
            console.log("preExistingGroups: " + JSON.stringify(preExistingGroups))
        }

        const newUser = {
            name: body.name,
            email: body.email ?? null,
            phoneNumber: body.phoneNumber ?? null,
            location: body.location ?? null,
            birthday: body.birthday ?? null,
            firebaseId: body.firebaseId,
            groups: preExistingGroups,
        };
        console.log("newUser: " + JSON.stringify(newUser))
        await admin.database().ref("approvedNumbers").child(body.firebaseId).set(newUser);
        //the invitations have been turned into real group memberships, so they are no longer outstanding
        if (preExistingGroups.length > 0) {
            await admin.database().ref("invitedUsers").child(body.phoneNumber).remove();
            //groups with suspendOnJoin on hold new members as inactive until an admin activates them
            for (const groupId of preExistingGroups) {
                if (await groupSuspendsOnJoin(groupId)) {
                    await admin.database().ref("member_rankings").child(groupId).child(body.firebaseId).update({ "suspended": true });
                }
            }
        }
        res.status(200).send(newUser);
    })
};

/**
 * When a user wants to join a group, either public or private, this function is called to add the user to the group.
 * If the group is private, a join request object is made and the admin of the group is notified.
 * If the group is public, the user is added to the group.
 * If the user has already been invited to the group, the user is added to the group.
 * @param {*} req 
 * @param {*} res 
 */
async function joinGroupRequest(req, res) {
    const body = req.body

    await admin.database().ref("groups-v2").child(body.groupId).once('value', async (snapshot) => {
        const group = snapshot.val();
        if (group == null) {
            res.status(400).send({ "result": "failure", "reason": "group not found" })
            return;
        }
        //asked before a private group's request is raised too, so nobody waits on an
        //admin for an approval that would be turned down at the last step
        if (await proSubscriptionRequiredToJoin(body.userId, body.groupId)) {
            res.send({ "result": "subscriptionRequired", "reason": SUBSCRIPTION_REQUIRED })
            return;
        }
        if (group.visibility == "public") {
            //append groupId to user's list of groups
            addGroupToUser(group);
        } else if (group.visibility == "private" || group.visibility == "unlisted") {//unlisted is just for testing.
            const request = {
                "userId": body.userId, "status": "pending", "dateInitiated": new Date().getTime(), "groupId": body.groupId
            }
            const adminIds = Object.values(group.admins ?? {})

            //the client only sends userId, so look up the phone number the invitations are keyed by
            const phoneNumber = body.phoneNumber ??
                (await admin.database().ref("approvedNumbers").child(body.userId).child("phoneNumber").once('value')).val()
            if (phoneNumber != null) {
                const invitationsSnapshot = await admin.database().ref("invitedUsers").child(phoneNumber).once('value')
                const allUserInvitations = Object.entries(invitationsSnapshot.val() ?? {})
                const invitationsToThisGroup = allUserInvitations.filter(([, invitation]) => invitation.group == body.groupId)
                if (invitationsToThisGroup.length > 0) {
                    //already invited, so consume the invitation and join them rather than asking the admins again
                    for (const [key, invitation] of invitationsToThisGroup) {
                        await admin.database().ref("invitedUsers").child(phoneNumber).child(key).remove()
                    }
                    const invitedName = invitationsToThisGroup[0][1].providedName ?? "A new user"
                    const registrationTokens = await notifications.getRegistrationTokensFromFirebaseIds(adminIds)
                    const message = {
                        "notification": { "title": "Invitation accepted", "body": invitedName + " has accepted the invitation to join " + group.name + "." },
                        "tokens": registrationTokens
                    };
                    await notifications.sendNotificationsToGroup(message, registrationTokens)
                    addGroupToUser(group);
                    return;
                }
            }

            //find any existing, pending and delete
            await admin.database().ref("joinRequests").child(body.groupId).once('value', async (snapshot) => {
                const allRequests = snapshot.val() ?? {};
                //delete any existing so we don't have duplicates
                for (const [key, request] of Object.entries(allRequests)) {
                    if (request.userId == body.userId && request.status == "pending") {
                        admin.database().ref("joinRequests").child(body.groupId).child(key).remove()
                    }
                }
                //add new request
                admin.database().ref("joinRequests").child(body.groupId).push(request)
                console.log("notifying admins...")
                // notify admins
                console.log("adminIds: " + JSON.stringify(adminIds))
                const registrationTokens = await notifications.getRegistrationTokensFromFirebaseIds(adminIds)
                const message = {
                    "notification": { "title": "New join request", "body": "A new user has requested to join " + group.name + ". Tap to view the request." },
                    "tokens": registrationTokens
                };

                await notifications.sendNotificationsToGroup(message, registrationTokens)
            }).then(() => {
                res.send({ "result": "pending" })
            })
        }
    }).catch((error) => { console.error(error); res.send(500, { "result": "failure", "reason": error }); });

    function addGroupToUser(group) {
        admin.database().ref("approvedNumbers").child(body.userId).child('groups').once('value', async (snapshotGroups) => {
            var groups = snapshotGroups.val();
            if (groups == null) {
                groups = [];
            }
            if (groups.includes(body.groupId)) {
                res.send({ "result": "failure", "reason": "already in group" });
            } else {
                //create member_ranking for this user. Groups with suspendOnJoin on
                //hold new members as inactive until an admin activates them.
                admin.database().ref("member_rankings").child(body.groupId).child(body.userId).set({ "utr": 4, "goodwill": 1, "suspended": group.suspendOnJoin === true })

                groups.push(body.groupId);
                admin.database().ref("approvedNumbers").child(body.userId).child("groups").set(groups);

                // Increment memberCount
                const memberCountRef = admin.database().ref("groups-v2").child(body.groupId).child("memberCount");
                const currentCount = (await memberCountRef.get()).val() || 0;
                await memberCountRef.set(currentCount + 1);

                res.send({ "result": "success" });
            }
        });
    }
}


async function toggleAdmin(req, res) {
    const body = req.body
    if (body.groupId == null || body.adminId == null || body.userId == null) {
        res.status(400).send({ "result": "failure", "reason": "groupId, adminId and userId are required" })
        return;
    }

    //lookup group
    admin.database().ref("groups-v2").child(body.groupId).once('value', async (snapshot) => {
        const group = snapshot.val();
        if (group == null) {
            res.status(400).send({ "result": "failure", "reason": "group not found" })
            return;
        }
        const adminId = await utilities.sanitizeUserIdToFirebaseId(body.adminId)
        const userIdFirebaseId = await utilities.sanitizeUserIdToFirebaseId(body.userId)
        console.log("adminId: " + adminId + ", userIdFirebaseId: " + userIdFirebaseId)
        //check that user is admin of group
        if (Object.values(group.admins).indexOf(adminId) === -1) {
            res.status(401).send({ "result": "failure", "reason": "user is not admin" })
            return;
        }
        console.log("admins: " + JSON.stringify(group.admins))
        newAdmins = Object.values(group.admins)
        if (Object.values(group.admins).indexOf(userIdFirebaseId) > -1) {
            console.log("removing admin")
            //make sure there are at least 2 admins before removing one
            if (group.admins.length == 1) {
                res.status(400).send({ "result": "failure", "reason": "cannot remove last admin" })
                return;
            }
            //remove userId from map of admins and keep as map
            newAdmins = utilities.removeByValue(group.admins, userIdFirebaseId)
        } else {
            console.log("adding admin")
            //add userId to list of admins
            group.admins[new Date().getTime()] = userIdFirebaseId
            newAdmins = group.admins
        }
        console.log("newAdmins: " + JSON.stringify(newAdmins))
        admin.database().ref("groups-v2").child(body.groupId).child("admins").set(newAdmins)
        res.send({ "isAdmin": Object.values(newAdmins).indexOf(userIdFirebaseId) > -1 })
    });
}

async function approveSetRequest(req, res) {
    const data = req.body
    console.log("req.body: " + JSON.stringify(data))
    const groupId = data.groupId;
    const setId = data.pushId;
    const userId = data.userId;
    const approve = data.approve;
    const setData = await admin.database().ref("sets-v2").child(groupId).child(setId).once('value').then((snapshot) => { return snapshot.val() });
    console.log("setData: " + JSON.stringify(setData))
    var isAuthorized = false;
    if (approve == null || groupId == null || setId == null || userId == null) {
        res.sendStatus(400)
        return;
    }
    if (setData.verification != null && setData.verification.isVerified == true) {
        res.send({ "message": "set already verified" })
        return;
    } else if (setData.contestation != null && setData.contestation.isContested == true) {
        res.send({ "message": "set is contested", "contestedBy": setData.contestation.contestedBy })
        return;
    }
    await admin.database().ref("groups-v2").child(data.groupId).child("admins").once('value', (snapshot) => {
        //admins are always authorized
        const admins = Object.values(snapshot.val())
        console.log("admins: " + JSON.stringify(admins))
        if (admins.includes(userId)) {
            console.log("request user is admin")
            isAuthorized = true
        } else {
            console.log("checking if user can approve")
            if (setData.submittedBy == userId) {
                res.status(403).send({ "message": "cannot approve own set" })
                return
            } else if (setData.winners.includes(setData.submittedBy)) {
                //a loser must approve this set
                console.log("winner submitted")
                if (setData.winners.includes(userId)) {
                    res.status(403).send({ "message": "cannot approve set submitted by teammate" })
                    return
                }
                else if (!setData.losers.includes(userId)) {
                    res.status(403).send({ "message": "not part of set" })
                    return
                } else if (setData.losers.includes(userId)) {
                    console.log("loser is authorized")
                    isAuthorized = true
                }
            } else if (setData.losers.includes(setData.submittedBy)) {
                //a winner must approve this set
                console.log("loser submitted")
                if (setData.losers.includes(userId)) {
                    res.status(403).send({ "message": "cannot approve set submitted by teammate" })
                    return
                }
                else if (!setData.winners.includes(userId)) {
                    res.status(403).send({ "message": "not part of set" })
                } else if (setData.winners.includes(userId)) {
                    console.log("winner is authorized")
                    isAuthorized = true
                }
            } else if (!setData.winners.includes(userId) && !setData.losers.includes(userId)) {
                res.status(403).send({ "message": "not part of set" })
                return
            } else if (setData.winners.concat(setData.losers).includes(userId)) {
                console.log("possibly admin reported set, but verifier was player")
                isAuthorized = true
            }
        }
    });
    console.log("isAuthorized: " + isAuthorized)
    //create new result
    if (isAuthorized) {
        if (approve == true) {
            setData.verification = { isVerified: true, verifiedBy: userId, dateVerified: new Date().getTime() }
            admin.database().ref("sets-v2").child(groupId).child(setId).set(setData)
            await utr.createResultFromSet(setId, setData, groupId);
            res.status(200).send({ "message": "set verified", "setData": setData })
        } else {
            setData.contestation = { isContested: true, contestedBy: userId, dateContested: new Date().getTime() }
            admin.database().ref("sets-v2").child(groupId).child(setId).set(setData)
            res.status(200).send({ "message": "set contested", "setData": setData })
        }
        return;
    }
    res.status(401).send({ "message": "User not authorized" })
}

async function approveJoinRequest(req, res) {
    const body = req.body

    console.log("request body: " + JSON.stringify(body))
    admin.database().ref("joinRequests").child(body.groupId).child(body.pushId).once('value', async (snapshot) => {
        const joinRequest = snapshot.val()
        console.log("joinRequest: " + JSON.stringify(joinRequest))
        if (joinRequest == null) {
            res.send({ "result": "failure", "reason": "joinRequest not found" })
        } else {
            let group = (await admin.database().ref("groups-v2").child(body.groupId).get()).val();
            //verify that user is admin
            const admins = group.admins
            if (!Object.values(admins).includes(body.adminId)) {
                console.log(body.adminId + " not found")
                res.sendStatus(401)
                return;
            }

            //a request can sit for days, and the user's group count can change while it
            //does, so the limit is checked again here rather than trusted from the ask
            if (await proSubscriptionRequiredToJoin(joinRequest.userId, body.groupId)) {
                //left pending: the request becomes approvable again if they subscribe
                res.send({ "result": "subscriptionRequired", "reason": SUBSCRIPTION_REQUIRED })
                return;
            }

            //change status of request to approved
            joinRequest.status = "approved"
            admin.database().ref("joinRequests").child(body.groupId).child(body.pushId).update(joinRequest)

            //append groupId to user's list of groups
            let userGroups = (await admin.database().ref("approvedNumbers").child(joinRequest.userId).child('groups').get()).val();
            if (userGroups == null) {
                userGroups = []
            }
            if (userGroups.includes(body.groupId)) {
                console.log("already in group, exiting")
                res.send({ "result": "failure", "reason": "already in group" })
                return
            } else {
                userGroups.push(body.groupId)
                admin.database().ref("approvedNumbers").child(joinRequest.userId).child("groups").set(userGroups)

                // Increment memberCount
                const memberCountRef = admin.database().ref("groups-v2").child(body.groupId).child("memberCount");
                const currentCount = (await memberCountRef.get()).val() || 0;
                await memberCountRef.set(currentCount + 1);

                res.send({ "result": "success", "userGroups": userGroups })
            }

            console.log("create member_ranking for this user")
            //groups with suspendOnJoin on hold new members as inactive until an admin activates them
            admin.database().ref("member_rankings").child(body.groupId).child(joinRequest.userId).set({ "utr": 4, "goodwill": 1, "suspended": group.suspendOnJoin === true })

            console.log("send notification to user")
            admin.database().ref("approvedNumbers").child(joinRequest.userId).once('value', (snapshot) => {
                const user = snapshot.val()
                console.log("user: " + JSON.stringify(user))
                notifications.getRegistrationTokensFromFirebaseIds([user.firebaseId]).then(registrationTokens => {
                    const message = {
                        "notification": {
                            "title": "You've been added to a group",
                            "body": "You have been added to " + group.name + ". Tap to view the group."
                        },
                        "tokens": registrationTokens
                    };
                    notifications.sendNotificationsToGroup(message, registrationTokens)
                })
            })

        }
    });
};

async function logout(req, res) {
    try {
        console.log("logout function called");
        let body = req.body ?? {};
        if (!body.firebaseId) return res.status(400).send("firebaseId is required");
        if (!body.deviceName) return res.status(400).send("deviceName is required");

        await admin
            .database()
            .ref("approvedNumbers")
            .child(body.firebaseId)
            .child("tokens")
            .child(body.deviceName)
            .remove();

        res.status(200).send({ result: "success", message: "logout successful" });
    } catch (error) {
        console.log("error:", error);
        res.status(400).send({ result: "error", message: String(error) });
    }
}


/**
 * This method is to invite an existing user to a new group or to invite a new user to a group. 
 * In the case of a new user, the phone number is added to the invitedUsers table.
 * In the case of an existing user, the user is added to the group and the member_ranking is created.
 * @param userPublicId - the user being invited to the group as entered by the user (only phone numbers supported). Since this value can be entered by an admin,
 * @param groupId - the group being invited to
 * @param adminId - the user who is inviting the new user
 * @param utr - the utr of the user being invited (optional). If null, a default 4.0 is used.
 * @param goodwill - the goodwill of the user being invited (optional). If null, a default 1.0 is used.
 */
async function inviteUserToGroup(req, res) {
    const body = req.body

    console.log("body: " + JSON.stringify(body))
    const adminId = await utilities.sanitizeUserIdToFirebaseId(body.adminId)
    admin.database().ref('groups-v2').child(body.groupId).child("admins").once('value', (snapshot) => {
        const adminList = snapshot.val()
        if (body.userPublicId == undefined) {
            res.status(400).send({ "groupId": body.groupId, "userPublicId": body.userPublicId, "message": "userPublicId is required" })
            return;
        }
        if (adminId == undefined) {
            res.status(400).send({ "groupId": body.groupId, "userPublicId": body.userPublicId, "message": "adminId is required" })
            return;
        }
        var foundAdmin = false
        for (const [key, value] of Object.entries(adminList)) {
            if (value == adminId) {
                foundAdmin = true
            }
        }
        if (!foundAdmin) {
            console.log(adminId + " not found")
            res.status(401).send({ "groupId": body.groupId, "userPublicId": body.userPublicId, "message": "adminId is not an admin of this group" })
            return;
        }
    }).then(() => {
        admin.database().ref("approvedNumbers").once('value', async (snapshot) => {
            const users = snapshot.val()
            var foundUser = false
            for (const [key, user] of Object.entries(users)) {
                if (user.phoneNumber == body.userPublicId) {
                    console.log("Found user: " + JSON.stringify(user))
                    foundUser = true;
                    if (user.groups == null) {
                        user.groups = [body.groupId]
                        console.log("User updated with group: " + JSON.stringify(user))
                        admin.database().ref("approvedNumbers").child(key).update(user)

                        // Increment memberCount
                        const memberCountRef = admin.database().ref("groups-v2").child(body.groupId).child("memberCount");
                        const currentCount = (await memberCountRef.get()).val() || 0;
                        await memberCountRef.set(currentCount + 1);

                        res.status(200).send({ "groupId": body.groupId, "userPublicId": body.userPublicId, "message": "Existing user added to first group" })
                    } else if (user.groups.includes(body.groupId)) {
                        res.status(200).send({ "groupId": body.groupId, "userPublicId": body.userPublicId, "message": "User already in group" })
                    } else if (await proSubscriptionRequiredToJoin(key, body.groupId)) {
                        //an admin adding someone is still that someone joining a second
                        //group, so the invitation is turned down rather than being the
                        //way around the limit
                        res.status(200).send({ "groupId": body.groupId, "userPublicId": body.userPublicId, "message": SUBSCRIPTION_REQUIRED })
                        return;
                    } else {
                        user.groups.push(body.groupId)
                        console.log(user.groups)
                        admin.database().ref("approvedNumbers").child(key).update(user)

                        // Increment memberCount
                        const memberCountRef = admin.database().ref("groups-v2").child(body.groupId).child("memberCount");
                        const currentCount = (await memberCountRef.get()).val() || 0;
                        await memberCountRef.set(currentCount + 1);

                        res.status(200).send({ "groupId": body.groupId, "userPublicId": body.userPublicId, "message": "Existing user added to new group" })
                    }
                    //create member_ranking for this user
                    createMemberRanking(key);
                    return;
                }
            }
            if (!foundUser) {
                var newUser = { "group": body.groupId, "adminId": adminId, "dateInvited": new Date().getTime(), "publicId": body.userPublicId, "providedName": body.providedName }
                let pushKey = admin.database().ref("invitedUsers").child(body.userPublicId).push()
                pushKey.set(newUser)
                console.log("pushKey: " + JSON.stringify(pushKey))
                createMemberRanking(body.userPublicId);
                res.status(200).send({ "groupId": body.groupId, "userPublicId": body.userPublicId, "message": "User invited to group. Once they create an account they will be added to the group." })
            }
        })
    })

    function createMemberRanking(key) {
        if (body.utr != null && body.goodwill != null) {
            admin.database().ref("member_rankings").child(body.groupId).child(key).set({ "utr": body.utr, "goodwill": body.goodwill });
        }
    }
}


/** This method is to update an existing group members utr, goodwill, or suspended value.
 * @param groupId - the specific group this user's data is being modified in. Only a user can modify their own data, but this is group/user data.
 * @param adminId - the admin of the group
 * @param utr - the utr of the user being updated
 * @param goodwill - the goodwill of the user being updated
 * @param suspended - whether the user is suspended from the group
 * @param firebaseId - the firebaseId of the user being modified. If this value cannot be provided, the invitedUserToGroup function should be called.
 * @param name - optional. The player's name, which lives on the user record rather than the membership.
 * @param location - optional. The player's location, or null to clear it. Also on the user record.
 */
async function modifyGroupMember(req, res) {
    try {
        const body = req.body

        console.log("body:", JSON.stringify(body));

        // Validate required fields up front
        if (!body.adminId) {
            return res.status(400).json({ groupId: body.groupId, userPublicId: body.userPublicId, message: "adminId is required" });
        }
        if (!body.groupId) {
            return res.status(400).json({ userPublicId: body.userPublicId, message: "groupId is required" });
        }
        if (!body.firebaseId) {
            return res.status(400).json({ groupId: body.groupId, userPublicId: body.userPublicId, message: "firebaseId is required" });
        }

        const adminId = await utilities.sanitizeUserIdToFirebaseId(body.adminId);

        // Check that modifier is admin
        const adminsSnap = await admin.database().ref('groups-v2').child(body.groupId).child('admins').once('value');
        const adminList = adminsSnap.val() || {};
        console.log(adminsSnap.ref.toString());
        console.log("adminList:", JSON.stringify(adminList));

        const isAdmin = Object.values(adminList).some(v => v === adminId);
        if (!isAdmin) {
            console.log(adminId, "not found in admins");
            return res.status(403).json({ groupId: body.groupId, userPublicId: body.userPublicId, message: "adminId is not an admin of this group" });
        }

        console.log(`validated adminId: ${adminId}`);
        console.log(`updating member ranking for user: ${body.firebaseId} in group: ${body.groupId} with utr: ${body.utr} goodwill: ${body.goodwill} suspended: ${body.suspended}`);

        await admin.database()
            .ref("member_rankings")
            .child(body.groupId)
            .child(body.firebaseId)
            .update({ utr: body.utr, goodwill: body.goodwill, suspended: body.suspended, lockUtr: body.lockUtr });

        await updateUserRecord(body);

        return res.status(200).json({ groupId: body.groupId, userPublicId: body.userPublicId, message: "User updated" });
    } catch (err) {
        console.error("modifyGroupMember error:", err);
        // Ensure we only try to respond if headers aren't already sent
        if (!res.headersSent) {
            return res.status(500).json({ message: "Internal server error" });
        }
        // If headers already sent, just log — Express will handle the rest
    }
}

/**
 * Name and location belong to the player, not to a membership, so an admin
 * editing them writes to the user record. Older app versions send neither key,
 * and an invited player has no user record yet (their id is an invite key), so
 * both cases are left alone.
 * @param body - the modifyGroupMember request body, already checked for admin rights
 */
async function updateUserRecord(body) {
    const nameProvided = typeof body.name === "string" && body.name.trim().length > 0;
    const locationProvided = body.location !== undefined;
    if (!nameProvided && !locationProvided) {
        return;
    }

    const userRef = admin.database().ref("approvedNumbers").child(body.firebaseId);
    const userSnap = await userRef.once('value');
    if (!userSnap.exists()) {
        console.log("no user record for", body.firebaseId, "- skipping name/location update");
        return;
    }

    const updates = {};
    if (nameProvided) {
        updates.name = body.name.trim();
    }
    if (locationProvided) {
        const location = typeof body.location === "string" ? body.location.trim() : null;
        updates.location = location === null || location === "" ? null : location;
    }
    console.log("updating user record", body.firebaseId, JSON.stringify(updates));
    await userRef.update(updates);
}

/**
 * Removes a player from a group. Only an admin of the group can remove another
 * player; anyone can remove themselves (leaving the group), which is the case
 * where adminId and firebaseId resolve to the same user.
 * @param groupId - the group to remove the player from
 * @param adminId - the user performing the removal (an admin, or the player themselves)
 * @param firebaseId - the firebaseId of the player to remove
 */
async function removePlayerFromGroup(req, res) {
    try {
        const body = req.body;
        console.log("removePlayerFromGroup body:", JSON.stringify(body));

        if (!body.groupId) {
            return res.status(400).json({ message: "groupId is required" });
        }
        if (!body.adminId) {
            return res.status(400).json({ message: "adminId is required" });
        }
        if (!body.firebaseId) {
            return res.status(400).json({ message: "firebaseId is required" });
        }

        const db = admin.database();
        const adminId = await utilities.sanitizeUserIdToFirebaseId(body.adminId);
        // Callers may send a public id for the player; fall back to what was sent
        // when the lookup finds nothing so the paths below stay unchanged.
        const targetId = (await utilities.sanitizeUserIdToFirebaseId(body.firebaseId)) || body.firebaseId;

        // Verify admin, unless the caller is removing themselves (leaving the group)
        const adminsSnap = await db.ref('groups-v2').child(body.groupId).child('admins').once('value');
        const adminList = adminsSnap.val() || {};

        const isSelfRemoval = adminId != null && adminId === targetId;
        const isAdmin = Object.values(adminList).some(v => v === adminId);
        if (!isAdmin && !isSelfRemoval) {
            return res.status(403).json({ message: "adminId is not an admin of this group" });
        }

        // Check if removing an admin (not allowed if they're the only admin)
        const playerIsAdmin = Object.values(adminList).some(v => v === targetId);
        const adminCount = Object.values(adminList).filter(v => !v.endsWith("_deleted")).length;
        if (playerIsAdmin && adminCount <= 1) {
            return res.status(400).json({
                message: isSelfRemoval
                    ? "You are the only admin of this group. Make someone else an admin before leaving."
                    : "Cannot remove the only admin. Transfer admin rights first."
            });
        }

        // Remove group from user's groups array
        const userGroupsSnap = await db.ref("approvedNumbers").child(targetId).child("groups").once('value');
        const userGroups = userGroupsSnap.val() || [];
        const newGroups = userGroups.filter(g => g !== body.groupId);
        await db.ref("approvedNumbers").child(targetId).child("groups").set(newGroups);

        // Remove member_rankings entry
        await db.ref("member_rankings").child(body.groupId).child(targetId).remove();

        // If player was admin, mark them as deleted in admin list
        if (playerIsAdmin) {
            for (const [key, value] of Object.entries(adminList)) {
                if (value === targetId) {
                    await db.ref("groups-v2").child(body.groupId).child("admins").child(key).set(value + "_deleted");
                }
            }
        }

        // Decrement memberCount
        const memberCountRef = db.ref("groups-v2").child(body.groupId).child("memberCount");
        const currentCount = (await memberCountRef.get()).val() || 0;
        if (currentCount > 0) {
            await memberCountRef.set(currentCount - 1);
        }

        return res.status(200).json({ result: "success", message: "Player removed from group" });
    } catch (err) {
        console.error("removePlayerFromGroup error:", err);
        if (!res.headersSent) {
            return res.status(500).json({ message: "Internal server error" });
        }
    }
}

function deleteAccount(req, res) {
    const body = req.body

    const db = admin.database();
    console.log("req.body: " + JSON.stringify(body))
    const removedLog = []
    const promises = []
    const usersPromise = admin.database().ref("approvedNumbers").child(body.userId).once('value', (snapshot) => {
        const user = snapshot.val()
        console.log("user: " + JSON.stringify(user))
        if (user != null && user.groups != null) {
            user.groups.forEach(group => {
                console.log("group: " + group)
                //remove as admin
                const adminPromise = db.ref("groups-v2").child(group).child("admins").once('value', async (snapshot) => {
                    //if group only has 1 admin, delete group
                    const adminList = snapshot.val()
                    if (adminList.length == 1) {
                        console.log("only 1 admin in group. removing group: " + group)
                        db.ref("groups-v2").child(group).remove()
                        removedLog.push("groups-v2." + group)
                        return;
                    }
                    //if user is admin, remove them from the list
                    console.log("adminList: " + JSON.stringify(adminList))
                    for (const [key, value] of Object.entries(adminList)) {
                        console.log("key: " + key + " value: " + value)
                        if (value == body.userId) {
                            adminList[key] = value + "_deleted"
                            console.log("adminList: " + JSON.stringify(adminList))
                            removedLog.push("groups-v2." + group + ".admins." + key)
                            db.ref("groups-v2").child(group).child("admins").set(adminList)
                        }
                    }

                    // Decrement memberCount (only if group wasn't deleted)
                    const memberCountRef = db.ref("groups-v2").child(group).child("memberCount");
                    const currentCount = (await memberCountRef.get()).val() || 0;
                    if (currentCount > 0) {
                        await memberCountRef.set(currentCount - 1);
                    }
                })
                promises.push(adminPromise)
                //remove member rankings for groups
                removedLog.push("member_ranking." + group + "." + body.userId)
                db.ref("member_rankings").child(group).child(body.userId).remove()

                //remove join requests
                const joinPromise = db.ref("joinRequests").child(group).once('value', (snapshot) => {
                    const joinRequests = snapshot.val()
                    if (joinRequests == null) return;
                    for (const [key, request] of Object.entries(joinRequests)) {
                        if (request.userId == body.userId) {
                            db.ref("joinRequests").child(group).child(key).remove()
                            removedLog.push("joinRequests." + key)
                        }
                    }
                });
                promises.push(joinPromise)
            });
        }
    }).then(() => {
        //remove actual user
        db.ref("approvedNumbers").child(body.userId).remove()
        removedLog.push("approvedNumbers." + body.userId)
    });
    promises.push(usersPromise)


    //remove subscriptions
    const subPromise = db.ref("subscriptions").once('value', (snapshot) => {
        const subscriptions = snapshot.val()
        for (const [key, subscription] of Object.entries(subscriptions)) {
            if (subscription.userId == body.userId) {
                db.ref("subscriptions").child(key).remove()
                removedLog.push("subscription." + key)
            }
        }
    });
    promises.push(subPromise)
    Promise.all(promises).then(() => {
        console.log("removedLog: " + removedLog)
        res.send({ "result": "success", "log": removedLog })
    });
};

async function createGroup(req, res) {
    const body = req.body;
    console.log("body: " + JSON.stringify(body))
    if (body.group == null || body.firebaseId == null || body.publicUserId == null) {
        res.status(400).send({ "result": "failure", "reason": "group, firebaseId and publicUserId are required" })
        return;
    }
    //validate properties on group
    if (body.group.name == null || body.group.id == null || body.group.scheduleIsOpen == null
        || body.group.visibility == null || body.group.meetups2 == null || body.group.sortingAlgorithm == null
    ) {
        res.status(400).send({ "result": "failure", "reason": "group.name, group.id, group.scheduleIsOpen, group.visibility, group.meetups2 and group.sortingAlgorithm are required" })
        return;
    }
    //inspect that all meetups2 are valid
    const validDays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
    for (const meetup of body.group.meetups2) {
        if (meetup.dayOfWeek == null || meetup.dayOfWeek < 0 || meetup.dayOfWeek > 6 || !validDays.includes(meetup.dayOfWeek)) {
            res.status(400).send({ "result": "failure", "reason": "all meetups2 must valid dayOfWeek" })
            return;
        }
    }

    const newGroup = {
        name: body.group.name,
        id: body.group.id,
        description: body.group.description,
        location: body.group.location,
        visibility: body.group.visibility,
        dateCreated: new Date().getTime(),
        admins: { 'creator': body.firebaseId },
        scheduleIsOpen: body.group.scheduleIsOpen,
        code: body.group.code,
        sortingAlgorithm: body.group.sortingAlgorithm,
        memberCount: 1,
        meetups2: body.group.meetups2,
        suspendOnJoin: body.group.suspendOnJoin === true,
    }
    const newGroupRef = admin.database().ref("groups-v2").child(body.group.id).set(newGroup);
    //add group to user's list of groups
    await admin.database().ref("approvedNumbers").child(body.firebaseId).child('groups').once('value').then((snapshot) => {
        const groups = snapshot.val() || [];
        groups.push(body.group.id);
        console.log("groups: " + JSON.stringify(groups))
        return admin.database().ref("approvedNumbers").child(body.firebaseId).child('groups').set(groups);
    });
    //create member_ranking for this user
    await admin.database().ref("member_rankings").child(body.group.id).child(body.publicUserId).set({ "utr": 4, "goodwill": 1, 'suspended': false });
    res.status(200).send({ "result": "success", "groupId": body.group.id, "group": newGroup })
}


async function deleteGroup(req, res) {
    const body = req.body

    const db = admin.database();
    console.log("req.body: " + JSON.stringify(body))
    const groupId = body.groupId;
    const adminId = body.adminId;

    const removedLog = [];
    console.log("deleteGroup called with groupId: " + groupId + " adminId: " + adminId)

    if (!groupId || !adminId || groupId.length == 0 || adminId.length == 0) {
        res.status(400).send({ result: 'failure', reason: 'missing groupId/adminId' });
        return;
    }

    // 1) Fetch & validate
    const groupSnap = await db.ref('groups-v2').child(groupId).once('value');
    const group = groupSnap.val();

    if (!group) {
        res.status(400).send({ result: 'failure', reason: 'group not found' });
        return;
    }
    if (!group.admins || !Object.values(group.admins).includes(adminId)) {
        res.status(400).send({ result: 'failure', reason: 'user is not admin' });
        return;
    }

    // 2) Stage writes
    const tasks = [];

    // remove group
    tasks.push(
        db.ref('groups-v2').child(groupId).remove().then(() => {
            removedLog.push(`groups-v2.${groupId}`);
        })
    );

    // remove member rankings
    tasks.push(
        db.ref('member_rankings').child(groupId).remove().then(() => {
            removedLog.push(`member_rankings.${groupId}`);
        })
    );

    // remove join requests (simplified)
    tasks.push(
        db.ref('joinRequests').child(groupId).remove().then(() => {
            removedLog.push(`joinRequests.${groupId}`);
        })
    );

    // remove group from all users
    tasks.push(
        db.ref('approvedNumbers').once('value').then((snap) => {
            const users = snap.val() || {};
            const updates = {};
            for (const [uid, user] of Object.entries(users)) {
                const groups = Array.isArray(user.groups) ? user.groups : [];
                if (groups.includes(groupId)) {
                    const newGroups = groups.filter((g) => g !== groupId);
                    updates[`approvedNumbers/${uid}/groups`] = newGroups;
                    removedLog.push(`approvedNumbers.${uid}.groups.${groupId}`);
                }
            }
            if (Object.keys(updates).length) {
                return db.ref().update(updates);
            }
        })
    );

    // 3) Execute
    await Promise.all(tasks);
    res.status(200).send({ result: 'success', log: removedLog });
    return;
}


function processLateSubmission(snapshot, writeLocation) {
    const original = snapshot.after.val()

    console.log(writeLocation)
    return admin.database().ref(writeLocation).once('value', (snapshot) => {
        const data = snapshot.val()
        var existingCount = 0
        if (data != null) {
            existingCount = data.length
        }
        const newPlayerRef = writeLocation + "/" + existingCount
        const newPlayerObj = { "name": utilities.shortenedName(original.name), "phoneNumber": original.phoneNumber, "firebaseId": original.firebaseId }
        console.log("adding player " + JSON.stringify(newPlayerObj) + " to " + newPlayerRef)
        admin.database().ref(newPlayerRef).set(newPlayerObj)
    })
}

const removeNullUndefined = obj => Object.entries(obj).filter(([_, v]) => v != null).reduce((acc, [k, v]) => ({ ...acc, [k]: v }), {});
