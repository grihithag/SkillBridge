let users = [];
let editingUserId = null;
let currentChatPartner = "";
let currentAccount = null;

const API_BASE = "/api";
const statusMessage = document.getElementById("appStatus");

async function apiRequest(path, options = {}) {
    const defaultHeaders = options.body instanceof FormData ? {} : { "Content-Type": "application/json" };
    const response = await fetch(`${API_BASE}${path}`, {
        ...options,
        headers: { ...defaultHeaders, ...(options.headers || {}) }
    });
    const result = response.status === 204 ? null : await response.json();
    if (!response.ok) {
        throw new Error(result && result.error ? result.error : "The request could not be completed.");
    }
    return result;
}

function showStatus(message, isError = false) {
    if (!statusMessage) return;
    statusMessage.textContent = message;
    statusMessage.classList.toggle("error", isError);
}

async function initializeApp() {
    try {
        users = await apiRequest("/users");
        await importLegacyProfiles();
        displayUsers(users);
        await displayCertificates();
        await displaySessions();
        await refreshAccountView();
        setDefaultSessionDate();
        showStatus("");
    } catch (error) {
        showStatus(`Unable to connect to the Skill Bridge server: ${error.message}`, true);
    }
}

async function refreshAccountView() {
    const result = await apiRequest("/auth/me");
    currentAccount = result.account;
    const forms = document.getElementById("accountForms");
    const dashboard = document.getElementById("verificationDashboard");
    forms.hidden = Boolean(currentAccount);
    dashboard.hidden = !currentAccount;
    if (!currentAccount) return;

    document.getElementById("accountSummary").textContent =
        `Signed in as ${currentAccount.name} (${currentAccount.email})`;
    const isAdmin = currentAccount.role === "admin";
    document.getElementById("studentVerification").hidden = isAdmin;
    document.getElementById("adminVerification").hidden = !isAdmin;
    if (isAdmin) {
        await displayAdminMarksheets();
    } else {
        await displayMyMarksheets();
    }
}

async function registerAccount(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const accountDetails = {
        name: document.getElementById("accountName").value,
        email: document.getElementById("registerEmail").value,
        password: document.getElementById("registerPassword").value
    };
    try {
        await apiRequest("/auth/register", {
            method: "POST",
            body: JSON.stringify(accountDetails)
        });
        form.reset();
        await refreshAccountView();
        showStatus("Account created. You can now submit a marksheet.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function loginAccount(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const credentials = {
        email: document.getElementById("loginEmail").value,
        password: document.getElementById("loginPassword").value
    };
    try {
        await apiRequest("/auth/login", {
            method: "POST",
            body: JSON.stringify(credentials)
        });
        form.reset();
        await refreshAccountView();
        showStatus("Signed in.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function logoutAccount() {
    try {
        await apiRequest("/auth/logout", { method: "POST", body: "{}" });
        await refreshAccountView();
        showStatus("Signed out.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function uploadMarksheet(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = document.getElementById("marksheetFile");
    const file = input.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
        showStatus("Choose a file no larger than 5 MB.", true);
        return;
    }
    const formData = new FormData();
    formData.append("file", file);
    try {
        await apiRequest("/marksheets", { method: "POST", body: formData });
        form.reset();
        await displayMyMarksheets();
        showStatus("Marksheet submitted for verification.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function displayMyMarksheets() {
    const list = document.getElementById("myMarksheetList");
    const documents = await apiRequest("/marksheets");
    list.replaceChildren();
    if (!documents.length) {
        list.appendChild(createEmptyMessage("You have not submitted any marksheets."));
        return;
    }
    documents.forEach(markSheet => {
        const card = createMarksheetCard(markSheet);
        const status = document.createElement("p");
        status.className = `verification-status ${markSheet.status}`;
        status.textContent = `Status: ${markSheet.status}`;
        const deleteButton = createActionButton("Delete submission", () => deleteMarksheet(markSheet.id));
        deleteButton.className = "delete-document";
        card.append(status, deleteButton);
        if (markSheet.reviewReason) {
            const reason = document.createElement("p");
            reason.textContent = `Review note: ${markSheet.reviewReason}`;
            card.appendChild(reason);
        }
        list.appendChild(card);
    });
}

async function displayAdminMarksheets() {
    const list = document.getElementById("adminMarksheetList");
    const documents = await apiRequest("/admin/marksheets");
    list.replaceChildren();
    if (!documents.length) {
        list.appendChild(createEmptyMessage("There are no marksheets to review."));
        return;
    }
    documents.forEach(markSheet => {
        const card = createMarksheetCard(markSheet);
        const owner = document.createElement("p");
        owner.textContent = `Student: ${markSheet.ownerName} (${markSheet.ownerEmail})`;
        card.appendChild(owner);
        const link = document.createElement("a");
        link.href = `${API_BASE}/marksheets/${encodeURIComponent(markSheet.id)}/file`;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "Download private document";
        card.appendChild(link);

        if (markSheet.status === "pending") {
            const reason = document.createElement("textarea");
            reason.rows = 2;
            reason.maxLength = 500;
            reason.placeholder = "Reason for rejection (required)";
            reason.setAttribute("aria-label", `Review note for ${markSheet.originalName}`);
            const actions = document.createElement("div");
            actions.className = "review-actions";
            actions.append(
                createActionButton("Verify", () => reviewMarksheet(markSheet.id, "verified", "")),
                createActionButton("Reject", () => reviewMarksheet(markSheet.id, "rejected", reason.value))
            );
            card.append(reason, actions);
        } else if (markSheet.reviewReason) {
            const reasonText = document.createElement("p");
            reasonText.textContent = `Review note: ${markSheet.reviewReason}`;
            card.appendChild(reasonText);
        }
        list.appendChild(card);
    });
}

function createMarksheetCard(markSheet) {
    const card = document.createElement("article");
    card.className = "record-card";
    const heading = document.createElement("h4");
    heading.textContent = markSheet.originalName;
    const details = document.createElement("p");
    const date = new Date(markSheet.submittedAt).toLocaleString();
    const size = (markSheet.sizeBytes / (1024 * 1024)).toFixed(2);
    details.textContent = `Submitted ${date} · ${size} MB`;
    card.append(heading, details);
    return card;
}

async function reviewMarksheet(id, status, reason) {
    try {
        await apiRequest(`/admin/marksheets/${encodeURIComponent(id)}/review`, {
            method: "POST",
            body: JSON.stringify({ status, reason })
        });
        await displayAdminMarksheets();
        showStatus(`Marksheet ${status}.`);
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function deleteMarksheet(id) {
    if (!confirm("Permanently delete this marksheet submission and its uploaded file?")) return;
    try {
        await apiRequest(`/marksheets/${encodeURIComponent(id)}`, { method: "DELETE" });
        await displayMyMarksheets();
        showStatus("Marksheet deleted.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

function createEmptyMessage(text) {
    const message = document.createElement("p");
    message.className = "section-subtitle";
    message.textContent = text;
    return message;
}

async function importLegacyProfiles() {
    if (users.length || localStorage.getItem("skillbridgeProfilesImported") === "true") return;
    let legacyUsers = [];
    try {
        legacyUsers = JSON.parse(localStorage.getItem("users") || "[]");
    } catch {
        return;
    }
    if (!Array.isArray(legacyUsers) || legacyUsers.length === 0) return;
    for (const user of legacyUsers) {
        await apiRequest("/users", { method: "POST", body: JSON.stringify(user) });
    }
    localStorage.setItem("skillbridgeProfilesImported", "true");
    localStorage.removeItem("users");
    users = await apiRequest("/users");
}

async function addUser() {
    const user = {
        name: document.getElementById("name").value,
        profilePic: document.getElementById("profilePic").value,
        location: document.getElementById("location").value,
        teachCategory: document.getElementById("teachCategory").value,
        teach: document.getElementById("teach").value,
        teachLevel: document.getElementById("teachLevel").value,
        learnCategory: document.getElementById("learnCategory").value,
        learn: document.getElementById("learn").value,
        learnLevel: document.getElementById("learnLevel").value
    };

    try {
        const savedUser = await apiRequest(editingUserId ? `/users/${encodeURIComponent(editingUserId)}` : "/users", {
            method: editingUserId ? "PUT" : "POST",
            body: JSON.stringify(user)
        });
        if (editingUserId) {
            users = users.map(existing => existing.id === editingUserId ? savedUser : existing);
        } else {
            users.push(savedUser);
        }
        editingUserId = null;
        document.getElementById("addButton").textContent = "Add Profile";
        document.querySelector(".profile-form").reset();
        displayUsers(users);
        showStatus("Profile saved.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

function displayUsers(data) {
    const list = document.getElementById("userList");
    list.replaceChildren();

    if (!data.length) {
        const emptyMessage = document.createElement("p");
        emptyMessage.className = "section-subtitle";
        emptyMessage.textContent = "No profiles found. Create a profile to get started.";
        list.appendChild(emptyMessage);
    }

    data.forEach(user => {
        const card = document.createElement("article");
        card.className = "user-card";

        if (user.profilePic) {
            const image = document.createElement("img");
            image.src = user.profilePic;
            image.alt = `${user.name}'s profile`;
            image.referrerPolicy = "no-referrer";
            card.appendChild(image);
        } else {
            const avatar = document.createElement("div");
            avatar.className = "user-avatar";
            avatar.textContent = user.name.charAt(0).toUpperCase();
            card.appendChild(avatar);
        }

        const info = document.createElement("div");
        info.className = "user-info";
        const name = document.createElement("strong");
        name.textContent = user.name;
        const details = document.createElement("p");
        details.textContent = [
            user.location ? `Location: ${user.location}` : "",
            `Teaches: ${user.teachCategory} - ${user.teach} (${user.teachLevel})`,
            `Wants: ${user.learnCategory} - ${user.learn} (${user.learnLevel})`
        ].filter(Boolean).join(" · ");
        info.append(name, details);

        const actions = document.createElement("div");
        actions.className = "user-actions";
        actions.append(
            createActionButton("Find Match", () => matchUser(user.id)),
            createActionButton("Complete Course", () => generateCertificate(user.id, user.teach)),
            createActionButton("Edit", () => editUser(user.id)),
            createActionButton("Delete", () => deleteUser(user.id))
        );
        card.append(info, actions);
        list.appendChild(card);
    });

    const select = document.getElementById("chatPartner");
    const previousPartner = select.value;
    select.replaceChildren(new Option("Select User to Chat", ""));
    users.forEach(user => select.add(new Option(user.name, user.id)));
    if (users.some(user => user.id === previousPartner)) {
        select.value = previousPartner;
    } else if (currentChatPartner) {
        currentChatPartner = "";
        document.getElementById("chatBox").replaceChildren();
    }
    updateProfileSelects();
}

function updateProfileSelects() {
    const selects = [
        ["sessionTeacher", "Select teacher profile"],
        ["sessionLearner", "Select learner profile"],
        ["reporterProfile", "Submit without selecting a profile"],
        ["reportedProfile", "Select a profile"]
    ];
    selects.forEach(([id, placeholder]) => {
        const select = document.getElementById(id);
        const previousValue = select.value;
        select.replaceChildren(new Option(placeholder, ""));
        users.forEach(user => select.add(new Option(user.name, user.id)));
        if (users.some(user => user.id === previousValue)) select.value = previousValue;
    });
}

function setDefaultSessionDate() {
    const input = document.getElementById("sessionDate");
    const localDate = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
    input.value = localDate.toISOString().slice(0, 16);
}

function createActionButton(label, action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", action);
    return button;
}

function editUser(userId) {
    const user = users.find(profile => profile.id === userId);
    if (!user) return;
    document.getElementById("name").value = user.name;
    document.getElementById("profilePic").value = user.profilePic || "";
    document.getElementById("location").value = user.location || "";
    document.getElementById("teachCategory").value = user.teachCategory;
    document.getElementById("teach").value = user.teach;
    document.getElementById("teachLevel").value = user.teachLevel;
    document.getElementById("learnCategory").value = user.learnCategory;
    document.getElementById("learn").value = user.learn;
    document.getElementById("learnLevel").value = user.learnLevel;
    editingUserId = userId;
    document.getElementById("addButton").textContent = "Update Profile";
    document.getElementById("profile").scrollIntoView({ behavior: "smooth" });
}

async function deleteUser(userId) {
    if (!confirm("Are you sure you want to delete this profile?")) return;
    try {
        await apiRequest(`/users/${encodeURIComponent(userId)}`, { method: "DELETE" });
        users = users.filter(user => user.id !== userId);
        displayUsers(users);
        await displayCertificates();
        showStatus("Profile deleted.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function searchSkill() {
    const params = new URLSearchParams();
    const search = document.getElementById("searchInput").value.trim();
    const category = document.getElementById("categoryFilter").value;
    if (search) params.set("search", search);
    if (category) params.set("category", category);

    try {
        displayUsers(await apiRequest(`/users?${params.toString()}`));
        showStatus("");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function selectChatPartner() {
    currentChatPartner = document.getElementById("chatPartner").value;
    await displayChat();
}

async function displayChat() {
    const chatBox = document.getElementById("chatBox");
    chatBox.replaceChildren();
    if (!currentChatPartner) return;
    try {
        const messages = await apiRequest(`/users/${encodeURIComponent(currentChatPartner)}/messages`);
        messages.forEach(message => {
            const item = document.createElement("p");
            item.textContent = `You: ${message.text}`;
            chatBox.appendChild(item);
        });
        chatBox.scrollTop = chatBox.scrollHeight;
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function sendMessage() {
    const input = document.getElementById("message");
    const text = input.value.trim();
    if (!text || !currentChatPartner) return;
    try {
        await apiRequest(`/users/${encodeURIComponent(currentChatPartner)}/messages`, {
            method: "POST",
            body: JSON.stringify({ text })
        });
        input.value = "";
        await displayChat();
        showStatus("");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function matchUser(userId) {
    try {
        const matches = await apiRequest(`/users/${encodeURIComponent(userId)}/matches`);
        alert(matches.length ? `Matched with: ${matches.map(user => user.name).join(", ")}` : "No match found");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function generateCertificate(userId, skill) {
    try {
        await apiRequest("/certificates", {
            method: "POST",
            body: JSON.stringify({ userId, skill })
        });
        await displayCertificates();
        showStatus("Certificate added.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function displayCertificates() {
    const list = document.getElementById("certificateList");
    if (!list) return;
    const certificates = await apiRequest("/certificates");
    list.replaceChildren();
    certificates.forEach(certificate => {
        const item = document.createElement("div");
        item.textContent = `🏆 ${certificate.userName} completed ${certificate.skill}`;
        list.appendChild(item);
    });
}

async function recordSession() {
    const dateValue = document.getElementById("sessionDate").value;
    const session = {
        teacherId: document.getElementById("sessionTeacher").value,
        learnerId: document.getElementById("sessionLearner").value,
        skill: document.getElementById("sessionSkill").value.trim(),
        sessionDate: dateValue ? new Date(dateValue).toISOString() : "",
        durationMinutes: Number(document.getElementById("sessionDuration").value),
        notes: document.getElementById("sessionNotes").value.trim()
    };
    try {
        await apiRequest("/sessions", { method: "POST", body: JSON.stringify(session) });
        document.getElementById("sessionSkill").value = "";
        document.getElementById("sessionNotes").value = "";
        document.getElementById("sessionDuration").value = "60";
        setDefaultSessionDate();
        await displaySessions();
        showStatus("Learning session saved.");
    } catch (error) {
        showStatus(error.message, true);
    }
}

async function displaySessions() {
    const list = document.getElementById("sessionList");
    const sessions = await apiRequest("/sessions");
    list.replaceChildren();
    if (!sessions.length) {
        const emptyMessage = document.createElement("p");
        emptyMessage.className = "section-subtitle";
        emptyMessage.textContent = "No learning sessions have been recorded yet.";
        list.appendChild(emptyMessage);
        return;
    }
    sessions.forEach(session => {
        const card = document.createElement("article");
        card.className = "record-card";
        const heading = document.createElement("h3");
        heading.textContent = session.skill;
        const details = document.createElement("p");
        details.textContent = `${session.teacherName} taught ${session.learnerName} · ${new Date(session.sessionDate).toLocaleString()} · ${session.durationMinutes} minutes`;
        card.append(heading, details);
        if (session.notes) {
            const notes = document.createElement("p");
            notes.textContent = `Notes: ${session.notes}`;
            card.appendChild(notes);
        }
        list.appendChild(card);
    });
}

async function submitReport() {
    const occurredAtValue = document.getElementById("incidentDate").value;
    let occurredAt = null;
    try {
        occurredAt = occurredAtValue ? new Date(occurredAtValue).toISOString() : null;
    } catch {
        showStatus("Enter a valid incident date.", true);
        return;
    }
    const report = {
        reporterId: document.getElementById("reporterProfile").value || null,
        reportedUserId: document.getElementById("reportedProfile").value,
        category: document.getElementById("reportCategory").value,
        details: document.getElementById("reportDetails").value.trim(),
        occurredAt
    };
    try {
        const result = await apiRequest("/reports", { method: "POST", body: JSON.stringify(report) });
        document.getElementById("reportedProfile").value = "";
        document.getElementById("reportCategory").value = "";
        document.getElementById("incidentDate").value = "";
        document.getElementById("reportDetails").value = "";
        showStatus(`Report recorded. Reference ID: ${result.id}`);
    } catch (error) {
        showStatus(error.message, true);
    }
}

// ================= AI CHATBOT =================
function sendAIMessage() {
    const input = document.getElementById("aiInput");
    const text = input.value.trim();
    if (!text) return;
    const box = document.getElementById("aiChatBox");

    const userMsg = document.createElement("p");
    userMsg.textContent = `You: ${text}`;
    box.appendChild(userMsg);

    const botMsg = document.createElement("p");
    botMsg.textContent = `AI: ${getAIResponse(text)}`;
    box.appendChild(botMsg);
    input.value = "";
    box.scrollTop = box.scrollHeight;
}

function getAIResponse(input) {
    const message = input.toLowerCase();
    if (message.includes("learn")) return "You can explore users and find teachers!";
    if (message.includes("teach")) return "Create a profile and share your skills!";
    if (message.includes("match")) return "Click 'Find Match' to see best matches!";
    if (message.includes("hello")) return "Hello! How can I help you today?";
    return "I'm your Skill Bridge assistant 😊";
}

document.addEventListener("DOMContentLoaded", initializeApp);
