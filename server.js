const http = require("node:http");
const { randomUUID, randomBytes, scrypt, timingSafeEqual } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { URL } = require("node:url");
const { promisify } = require("node:util");

const ROOT = __dirname;
const DEFAULT_DATA_FILE = path.join(ROOT, "data", "skillbridge.json");
const CATEGORIES = new Set(["Programming", "Design", "Languages", "Music", "Sports", "Other"]);
const LEVELS = new Set(["Beginner", "Intermediate", "Expert"]);
const REPORT_CATEGORIES = new Set([
  "Harassment or bullying",
  "Inappropriate messages or content",
  "Discrimination or hate speech",
  "Threats or safety concern",
  "Spam or scam",
  "Impersonation or fake profile",
  "Other"
]);
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_UPLOAD_BYTES + 128 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const scryptAsync = promisify(scrypt);
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8"
};

function createInitialData() {
  return { users: [], messages: {}, certificates: [], sessions: [], reports: [], accounts: [], documents: [] };
}

async function derivePassword(password, salt) {
  return Buffer.from(await scryptAsync(password, salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
  }));
}

function publicAccount(account) {
  return { id: account.id, name: account.name, email: account.email, role: account.role };
}

function publicDocument(document, includeOwnerEmail = false) {
  const result = {
    id: document.id,
    ownerName: document.ownerName,
    originalName: document.originalName,
    mimeType: document.mimeType,
    sizeBytes: document.sizeBytes,
    status: document.status,
    submittedAt: document.submittedAt,
    reviewedAt: document.reviewedAt,
    reviewReason: document.reviewReason
  };
  if (includeOwnerEmail) result.ownerEmail = document.ownerEmail;
  return result;
}

function hasExpectedFileSignature(buffer, mimeType) {
  if (mimeType === "application/pdf") return buffer.subarray(0, 5).toString("ascii") === "%PDF-";
  if (mimeType === "image/png") return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mimeType === "image/jpeg") return buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
  return false;
}

function parseCookies(request) {
  return (request.headers.cookie || "").split(";").reduce((cookies, part) => {
    const separator = part.indexOf("=");
    if (separator > 0) cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    return cookies;
  }, {});
}

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(data));
}

function readBuffer(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Uploaded data is too large"), { statusCode: 413 }));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    request.on("error", reject);
  });
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    let tooLarge = false;
    request.setEncoding("utf8");
    request.on("data", chunk => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      body += chunk;
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Request body is too large"), { statusCode: 413 }));
        return;
      }
      if (!body) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(Object.assign(new Error("Request body must be a JSON object"), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON"), { statusCode: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function validateUser(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw Object.assign(new Error("A profile object is required"), { statusCode: 400 });
  }

  const fields = ["name", "profilePic", "location", "teachCategory", "teach", "teachLevel", "learnCategory", "learn", "learnLevel"];
  const user = {};
  for (const field of fields) {
    const value = input[field] == null ? "" : input[field];
    if (typeof value !== "string") {
      throw Object.assign(new Error(`${field} must be a string`), { statusCode: 400 });
    }
    user[field] = value.trim();
    if (user[field].length > 500) {
      throw Object.assign(new Error(`${field} is too long`), { statusCode: 400 });
    }
  }

  if (!user.name || !user.teach || !user.learn || !user.teachCategory || !user.learnCategory) {
    throw Object.assign(new Error("Name, skills, and skill categories are required"), { statusCode: 400 });
  }
  if (!CATEGORIES.has(user.teachCategory) || !CATEGORIES.has(user.learnCategory)) {
    throw Object.assign(new Error("Select a valid skill category"), { statusCode: 400 });
  }
  if (!LEVELS.has(user.teachLevel) || !LEVELS.has(user.learnLevel)) {
    throw Object.assign(new Error("Select a valid skill level"), { statusCode: 400 });
  }
  if (user.profilePic) {
    let imageUrl;
    try {
      imageUrl = new URL(user.profilePic);
    } catch {
      throw Object.assign(new Error("Profile picture must be a valid http or https URL"), { statusCode: 400 });
    }
    if (!["http:", "https:"].includes(imageUrl.protocol)) {
      throw Object.assign(new Error("Profile picture must be a valid http or https URL"), { statusCode: 400 });
    }
  }
  return user;
}

function createServer(options = {}) {
  const dataFile = options.dataFile || DEFAULT_DATA_FILE;
  const dataDirectory = options.dataDirectory || path.dirname(dataFile);
  const marksheetDirectory = path.join(dataDirectory, "marksheets");
  const adminCredentials = options.adminCredentials || {
    email: process.env.ADMIN_EMAIL,
    password: process.env.ADMIN_PASSWORD
  };
  let data;
  let writeQueue = Promise.resolve();
  const authSessions = new Map();

  async function loadData() {
    try {
      const contents = await fs.readFile(dataFile, "utf8");
      const loaded = JSON.parse(contents);
      if (!loaded || !Array.isArray(loaded.users) || !loaded.messages || !Array.isArray(loaded.certificates)) {
        throw new Error("Stored data has an invalid structure");
      }
      loaded.sessions = loaded.sessions || [];
      loaded.reports = loaded.reports || [];
      loaded.accounts = loaded.accounts || [];
      loaded.documents = loaded.documents || [];
      if (!Array.isArray(loaded.sessions) || !Array.isArray(loaded.reports) ||
          !Array.isArray(loaded.accounts) || !Array.isArray(loaded.documents)) {
        throw new Error("Stored app data has an invalid structure");
      }
      data = loaded;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      data = createInitialData();
      await persist(data);
    }

    await configureAdminAccount();
  }

  async function configureAdminAccount() {
    const email = typeof adminCredentials.email === "string" ? adminCredentials.email.trim().toLowerCase() : "";
    const password = typeof adminCredentials.password === "string" ? adminCredentials.password : "";
    if (!email && !password) return;
    if (!email || !password) throw new Error("Set both ADMIN_EMAIL and ADMIN_PASSWORD to configure the admin account");
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12 || password.length > 128) {
      throw new Error("Admin setup requires a valid email and a password of 12 to 128 characters");
    }

    const existing = data.accounts.find(account => account.email === email);
    const salt = randomBytes(16).toString("hex");
    const passwordHash = (await derivePassword(password, salt)).toString("hex");
    if (existing) {
      existing.role = "admin";
      existing.passwordSalt = salt;
      existing.passwordHash = passwordHash;
    } else {
      data.accounts.push({
        id: randomUUID(),
        name: "Skill Bridge Admin",
        email,
        role: "admin",
        passwordSalt: salt,
        passwordHash,
        createdAt: new Date().toISOString()
      });
    }
    await persist(data);
  }

  async function persist(nextData) {
    await fs.mkdir(path.dirname(dataFile), { recursive: true });
    const temporaryFile = `${dataFile}.${randomUUID()}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(nextData, null, 2), "utf8");
    await fs.rename(temporaryFile, dataFile);
  }

  function updateData(mutator) {
    const operation = writeQueue.then(async () => {
      const nextData = structuredClone(data);
      const result = mutator(nextData);
      await persist(nextData);
      data = nextData;
      return result;
    });
    writeQueue = operation.catch(() => {});
    return operation;
  }

  function findUser(userId) {
    return data.users.find(user => user.id === userId);
  }

  function getAuthenticatedAccount(request) {
    const token = parseCookies(request).skillbridge_session;
    if (!token) return null;
    const session = authSessions.get(token);
    if (!session || session.expiresAt <= Date.now()) {
      authSessions.delete(token);
      return null;
    }
    return data.accounts.find(account => account.id === session.accountId) || null;
  }

  function setAuthCookie(request, response, accountId) {
    const token = randomBytes(32).toString("base64url");
    authSessions.set(token, { accountId, expiresAt: Date.now() + SESSION_TTL_MS });
    const secure = request.socket.encrypted || process.env.NODE_ENV === "production" ? "; Secure" : "";
    response.setHeader("Set-Cookie", `skillbridge_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`);
  }

  function clearAuthCookie(request, response) {
    const token = parseCookies(request).skillbridge_session;
    if (token) authSessions.delete(token);
    const secure = request.socket.encrypted || process.env.NODE_ENV === "production" ? "; Secure" : "";
    response.setHeader("Set-Cookie", `skillbridge_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
  }

  async function handleApi(request, response, url) {
    const parts = url.pathname.split("/").filter(Boolean);

    if (request.method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, { status: "ok" });
      return;
    }

    if (parts[0] === "api" && parts[1] === "auth") {
      if (request.method === "GET" && parts.length === 3 && parts[2] === "me") {
        const account = getAuthenticatedAccount(request);
        sendJson(response, 200, { account: account ? publicAccount(account) : null });
        return;
      }
      if (request.method === "POST" && parts.length === 3 && parts[2] === "register") {
        const body = await readBody(request);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!name || name.length > 100 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          sendJson(response, 400, { error: "Enter a name and a valid email address" });
          return;
        }
        if (password.length < 12 || password.length > 128) {
          sendJson(response, 400, { error: "Password must be between 12 and 128 characters" });
          return;
        }
        const salt = randomBytes(16).toString("hex");
        const account = {
          id: randomUUID(),
          name,
          email,
          role: "student",
          passwordSalt: salt,
          passwordHash: (await derivePassword(password, salt)).toString("hex"),
          createdAt: new Date().toISOString()
        };
        await updateData(nextData => {
          if (nextData.accounts.some(existing => existing.email === email)) {
            throw Object.assign(new Error("An account with that email already exists"), { statusCode: 409 });
          }
          nextData.accounts.push(account);
        });
        setAuthCookie(request, response, account.id);
        sendJson(response, 201, { account: publicAccount(account) });
        return;
      }
      if (request.method === "POST" && parts.length === 3 && parts[2] === "login") {
        const body = await readBody(request);
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!email || password.length > 128) {
          sendJson(response, 401, { error: "Email or password is incorrect" });
          return;
        }
        const account = data.accounts.find(existing => existing.email === email);
        const salt = account ? account.passwordSalt : "skillbridge-invalid-account";
        const candidateHash = await derivePassword(password, salt);
        const expectedHash = account ? Buffer.from(account.passwordHash, "hex") : Buffer.alloc(64);
        if (candidateHash.length !== expectedHash.length || !timingSafeEqual(candidateHash, expectedHash)) {
          sendJson(response, 401, { error: "Email or password is incorrect" });
          return;
        }
        setAuthCookie(request, response, account.id);
        sendJson(response, 200, { account: publicAccount(account) });
        return;
      }
      if (request.method === "POST" && parts.length === 3 && parts[2] === "logout") {
        clearAuthCookie(request, response);
        sendJson(response, 200, { loggedOut: true });
        return;
      }
      sendJson(response, 404, { error: "Authentication route not found" });
      return;
    }

    if (parts[0] !== "api" || !["users", "certificates", "sessions", "reports", "marksheets", "admin"].includes(parts[1])) {
      sendJson(response, 404, { error: "API route not found" });
      return;
    }

    if (parts[1] === "users" && parts.length === 2) {
      if (request.method === "GET") {
        const search = (url.searchParams.get("search") || "").trim().toLowerCase();
        const category = url.searchParams.get("category") || "";
        const users = data.users.filter(user => {
          const matchesCategory = !category || user.teachCategory === category || user.learnCategory === category;
          const searchable = [user.name, user.location, user.teach, user.teachCategory, user.teachLevel, user.learn, user.learnCategory, user.learnLevel].join(" ").toLowerCase();
          return matchesCategory && (!search || searchable.includes(search));
        });
        sendJson(response, 200, users);
        return;
      }
      if (request.method === "POST") {
        const user = validateUser(await readBody(request));
        user.id = randomUUID();
        user.createdAt = new Date().toISOString();
        await updateData(nextData => nextData.users.push(user));
        sendJson(response, 201, user);
        return;
      }
    }

    if (parts[1] === "users" && parts.length >= 3) {
      const userId = parts[2];
      if (parts[3] === "messages" && parts.length === 4) {
        if (!findUser(userId)) {
          sendJson(response, 404, { error: "User not found" });
          return;
        }
        const conversation = data.messages[userId] || [];
        if (request.method === "GET") {
          sendJson(response, 200, conversation);
          return;
        }
        if (request.method === "POST") {
          const body = await readBody(request);
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text || text.length > 2000) {
            sendJson(response, 400, { error: "Message must contain 1 to 2000 characters" });
            return;
          }
          const message = { id: randomUUID(), text, createdAt: new Date().toISOString() };
          await updateData(nextData => {
            nextData.messages[userId] = nextData.messages[userId] || [];
            nextData.messages[userId].push(message);
          });
          sendJson(response, 201, message);
          return;
        }
      }

      if (parts[3] === "matches" && parts.length === 4 && request.method === "GET") {
        const user = findUser(userId);
        if (!user) {
          sendJson(response, 404, { error: "User not found" });
          return;
        }
        const matches = data.users.filter(other => other.id !== userId && (
          other.learn.toLowerCase() === user.teach.toLowerCase() ||
          other.teach.toLowerCase() === user.learn.toLowerCase()
        ));
        sendJson(response, 200, matches);
        return;
      }

      if (parts.length === 3) {
        if (request.method === "PUT") {
          if (!findUser(userId)) {
            sendJson(response, 404, { error: "User not found" });
            return;
          }
          const user = validateUser(await readBody(request));
          user.id = userId;
          user.createdAt = findUser(userId).createdAt;
          user.updatedAt = new Date().toISOString();
          await updateData(nextData => {
            nextData.users = nextData.users.map(existing => existing.id === userId ? user : existing);
          });
          sendJson(response, 200, user);
          return;
        }
        if (request.method === "DELETE") {
          if (!findUser(userId)) {
            sendJson(response, 404, { error: "User not found" });
            return;
          }
          await updateData(nextData => {
            nextData.users = nextData.users.filter(user => user.id !== userId);
            delete nextData.messages[userId];
            nextData.certificates = nextData.certificates.filter(certificate => certificate.userId !== userId);
            nextData.sessions = nextData.sessions.filter(session =>
              session.teacherId !== userId && session.learnerId !== userId
            );
          });
          sendJson(response, 200, { deleted: true });
          return;
        }
      }
    }

    if (parts[1] === "certificates" && parts.length === 2) {
      if (request.method === "GET") {
        sendJson(response, 200, data.certificates);
        return;
      }
      if (request.method === "POST") {
        const body = await readBody(request);
        const user = typeof body.userId === "string" ? findUser(body.userId) : null;
        const skill = typeof body.skill === "string" ? body.skill.trim() : "";
        if (!user || !skill || skill.length > 500) {
          sendJson(response, 400, { error: "A valid user and skill are required" });
          return;
        }
        const certificate = {
          id: randomUUID(),
          userId: user.id,
          userName: user.name,
          skill,
          completedAt: new Date().toISOString()
        };
        await updateData(nextData => nextData.certificates.push(certificate));
        sendJson(response, 201, certificate);
        return;
      }
    }

    if (parts[1] === "sessions" && parts.length === 2) {
      if (request.method === "GET") {
        const sessions = [...data.sessions].sort((a, b) => b.sessionDate.localeCompare(a.sessionDate));
        sendJson(response, 200, sessions);
        return;
      }
      if (request.method === "POST") {
        const body = await readBody(request);
        const teacher = typeof body.teacherId === "string" ? findUser(body.teacherId) : null;
        const learner = typeof body.learnerId === "string" ? findUser(body.learnerId) : null;
        const skill = typeof body.skill === "string" ? body.skill.trim() : "";
        const durationMinutes = body.durationMinutes;
        const sessionDate = typeof body.sessionDate === "string" ? new Date(body.sessionDate) : null;
        if (body.notes != null && typeof body.notes !== "string") {
          sendJson(response, 400, { error: "Session notes must be text" });
          return;
        }
        const notes = typeof body.notes === "string" ? body.notes.trim() : "";
        if (!teacher || !learner || teacher.id === learner.id) {
          sendJson(response, 400, { error: "Select two different existing profiles for the session" });
          return;
        }
        if (!skill || skill.length > 200) {
          sendJson(response, 400, { error: "Session skill must contain 1 to 200 characters" });
          return;
        }
        if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
          sendJson(response, 400, { error: "Session duration must be between 1 and 1440 minutes" });
          return;
        }
        if (!sessionDate || Number.isNaN(sessionDate.getTime())) {
          sendJson(response, 400, { error: "Enter a valid session date and time" });
          return;
        }
        if (notes.length > 2000) {
          sendJson(response, 400, { error: "Session notes cannot exceed 2000 characters" });
          return;
        }
        const session = {
          id: randomUUID(),
          teacherId: teacher.id,
          teacherName: teacher.name,
          learnerId: learner.id,
          learnerName: learner.name,
          skill,
          durationMinutes,
          sessionDate: sessionDate.toISOString(),
          notes,
          createdAt: new Date().toISOString()
        };
        await updateData(nextData => nextData.sessions.push(session));
        sendJson(response, 201, session);
        return;
      }
    }

    if (parts[1] === "reports" && parts.length === 2 && request.method === "POST") {
      const body = await readBody(request);
      if (body.reporterId != null && typeof body.reporterId !== "string") {
        sendJson(response, 400, { error: "Reporter profile must be a string" });
        return;
      }
      if (body.occurredAt != null && body.occurredAt !== "" && typeof body.occurredAt !== "string") {
        sendJson(response, 400, { error: "Incident date must be text" });
        return;
      }
      const reporterId = typeof body.reporterId === "string" && body.reporterId ? body.reporterId : null;
      const reporter = reporterId ? findUser(reporterId) : null;
      const reportedUser = typeof body.reportedUserId === "string" ? findUser(body.reportedUserId) : null;
      const category = typeof body.category === "string" ? body.category : "";
      const details = typeof body.details === "string" ? body.details.trim() : "";
      const occurredAt = typeof body.occurredAt === "string" && body.occurredAt
        ? new Date(body.occurredAt)
        : null;
      if ((reporterId && !reporter) || !reportedUser || (reporter && reporter.id === reportedUser.id)) {
        sendJson(response, 400, { error: "Select a valid profile to report and an optional different reporter profile" });
        return;
      }
      if (!REPORT_CATEGORIES.has(category)) {
        sendJson(response, 400, { error: "Select a valid report category" });
        return;
      }
      if (!details || details.length > 5000) {
        sendJson(response, 400, { error: "Report details must contain 1 to 5000 characters" });
        return;
      }
      if (occurredAt && Number.isNaN(occurredAt.getTime())) {
        sendJson(response, 400, { error: "Enter a valid incident date" });
        return;
      }
      const report = {
        id: randomUUID(),
        reporterId: reporter ? reporter.id : null,
        reporterName: reporter ? reporter.name : null,
        reportedUserId: reportedUser.id,
        reportedUserName: reportedUser.name,
        category,
        details,
        occurredAt: occurredAt ? occurredAt.toISOString() : null,
        submittedAt: new Date().toISOString(),
        status: "received"
      };
      await updateData(nextData => nextData.reports.push(report));
      sendJson(response, 201, { id: report.id, status: report.status });
      return;
    }

    if (parts[1] === "marksheets") {
      const account = getAuthenticatedAccount(request);
      if (!account) {
        sendJson(response, 401, { error: "Sign in to access marksheets" });
        return;
      }

      if (parts.length === 2 && request.method === "GET") {
        const documents = data.documents
          .filter(document => document.ownerId === account.id)
          .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
          .map(document => publicDocument(document));
        sendJson(response, 200, documents);
        return;
      }

      if (parts.length === 2 && request.method === "POST") {
        const contentType = request.headers["content-type"] || "";
        if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
          sendJson(response, 400, { error: "Upload must use multipart form data" });
          return;
        }
        const contentLength = Number(request.headers["content-length"]);
        if (Number.isFinite(contentLength) && contentLength > MAX_MULTIPART_BYTES) {
          sendJson(response, 413, { error: "Uploaded data is too large" });
          return;
        }

        const body = await readBuffer(request, MAX_MULTIPART_BYTES);
        let form;
        try {
          form = await new Request("http://localhost/upload", {
            method: "POST",
            headers: { "Content-Type": contentType },
            body
          }).formData();
        } catch {
          throw Object.assign(new Error("Upload form is invalid"), { statusCode: 400 });
        }
        const files = form.getAll("file");
        const file = files.length === 1 ? files[0] : null;
        if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function" || !file.name) {
          sendJson(response, 400, { error: "Select one PDF, JPG, or PNG file" });
          return;
        }
        if (file.size < 1 || file.size > MAX_UPLOAD_BYTES) {
          sendJson(response, 413, { error: "Each marksheet must be no larger than 5 MB" });
          return;
        }

        const extension = path.extname(path.basename(file.name)).toLowerCase();
        const mimeType = extension === ".pdf"
          ? "application/pdf"
          : [".jpg", ".jpeg"].includes(extension)
            ? "image/jpeg"
            : extension === ".png"
              ? "image/png"
              : "";
        if (!mimeType) {
          sendJson(response, 400, { error: "Only PDF, JPG, and PNG files are accepted" });
          return;
        }
        const fileBuffer = Buffer.from(await file.arrayBuffer());
        if (!hasExpectedFileSignature(fileBuffer, mimeType)) {
          sendJson(response, 400, { error: "The file contents do not match the selected document type" });
          return;
        }

        const id = randomUUID();
        const storedName = `${id}${extension}`;
        const storedPath = path.join(marksheetDirectory, storedName);
        const originalName = path.basename(file.name).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 128) || "marksheet";
        const document = {
          id,
          ownerId: account.id,
          ownerName: account.name,
          ownerEmail: account.email,
          originalName,
          storedName,
          mimeType,
          sizeBytes: fileBuffer.length,
          status: "pending",
          submittedAt: new Date().toISOString(),
          reviewedAt: null,
          reviewReason: ""
        };
        await fs.mkdir(marksheetDirectory, { recursive: true });
        await fs.writeFile(storedPath, fileBuffer, { flag: "wx" });
        try {
          await updateData(nextData => nextData.documents.push(document));
        } catch (error) {
          await fs.rm(storedPath, { force: true });
          throw error;
        }
        sendJson(response, 201, publicDocument(document));
        return;
      }

      if (parts.length === 3 && request.method === "DELETE") {
        const document = data.documents.find(item => item.id === parts[2]);
        if (!document) {
          sendJson(response, 404, { error: "Marksheet not found" });
          return;
        }
        if (document.ownerId !== account.id && account.role !== "admin") {
          sendJson(response, 403, { error: "You cannot delete this marksheet" });
          return;
        }
        const storedName = await updateData(nextData => {
          const index = nextData.documents.findIndex(item => item.id === parts[2]);
          if (index < 0) throw Object.assign(new Error("Marksheet not found"), { statusCode: 404 });
          return nextData.documents.splice(index, 1)[0].storedName;
        });
        await fs.rm(path.join(marksheetDirectory, storedName), { force: true });
        sendJson(response, 200, { deleted: true });
        return;
      }

      if (parts.length === 4 && parts[3] === "file" && request.method === "GET") {
        const document = data.documents.find(item => item.id === parts[2]);
        if (!document) {
          sendJson(response, 404, { error: "Marksheet not found" });
          return;
        }
        if (document.ownerId !== account.id && account.role !== "admin") {
          sendJson(response, 403, { error: "You cannot access this marksheet" });
          return;
        }
        const content = await fs.readFile(path.join(marksheetDirectory, document.storedName));
        const safeName = document.originalName.replace(/[^a-zA-Z0-9._-]/g, "_");
        response.writeHead(200, {
          "Content-Type": document.mimeType,
          "Content-Length": content.length,
          "Content-Disposition": `attachment; filename="${safeName}"`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "SAMEORIGIN"
        });
        response.end(content);
        return;
      }
      sendJson(response, 404, { error: "Marksheet route not found" });
      return;
    }

    if (parts[1] === "admin" && parts[2] === "marksheets") {
      const account = getAuthenticatedAccount(request);
      if (!account) {
        sendJson(response, 401, { error: "Sign in to access the review queue" });
        return;
      }
      if (account.role !== "admin") {
        sendJson(response, 403, { error: "Administrator access is required" });
        return;
      }
      if (parts.length === 3 && request.method === "GET") {
        const documents = [...data.documents]
          .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
          .map(document => publicDocument(document, true));
        sendJson(response, 200, documents);
        return;
      }
      if (parts.length === 5 && parts[4] === "review" && request.method === "POST") {
        const body = await readBody(request);
        const status = body.status;
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        if (!["verified", "rejected"].includes(status)) {
          sendJson(response, 400, { error: "Review status must be verified or rejected" });
          return;
        }
        if (status === "rejected" && !reason) {
          sendJson(response, 400, { error: "Provide a reason when rejecting a marksheet" });
          return;
        }
        if (reason.length > 500) {
          sendJson(response, 400, { error: "Review reason cannot exceed 500 characters" });
          return;
        }
        const reviewedDocument = await updateData(nextData => {
          const document = nextData.documents.find(item => item.id === parts[3]);
          if (!document) throw Object.assign(new Error("Marksheet not found"), { statusCode: 404 });
          if (document.status !== "pending") {
            throw Object.assign(new Error("This marksheet has already been reviewed"), { statusCode: 409 });
          }
          document.status = status;
          document.reviewedAt = new Date().toISOString();
          document.reviewReason = reason;
          document.reviewerId = account.id;
          return document;
        });
        sendJson(response, 200, publicDocument(reviewedDocument, true));
        return;
      }
      sendJson(response, 404, { error: "Administrator marksheet route not found" });
      return;
    }

    sendJson(response, 405, { error: "Method not allowed" });
  }

  const server = http.createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        if (request.method !== "GET" && request.headers.origin) {
          let origin;
          try {
            origin = new URL(request.headers.origin);
          } catch {
            sendJson(response, 403, { error: "Request origin is invalid" });
            return;
          }
          if (!["http:", "https:"].includes(origin.protocol) || origin.host !== request.headers.host) {
            sendJson(response, 403, { error: "Cross-origin changes are not allowed" });
            return;
          }
        }
        await handleApi(request, response, url);
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        sendJson(response, 405, { error: "Method not allowed" });
        return;
      }
      const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
      const filename = path.join(ROOT, path.basename(pathname));
      if (!["index.html", "script.js", "style.css"].includes(path.basename(filename))) {
        sendJson(response, 404, { error: "Page not found" });
        return;
      }
      const content = await fs.readFile(filename);
      response.writeHead(200, {
        "Content-Type": MIME_TYPES[path.extname(filename)],
        "Content-Length": content.length,
        "X-Content-Type-Options": "nosniff"
      });
      response.end(request.method === "HEAD" ? undefined : content);
    } catch (error) {
      if (response.headersSent || response.destroyed) return;
      const statusCode = error.statusCode || (error.code === "ENOENT" ? 404 : 500);
      if (statusCode === 500) console.error("Request failed:", error);
      sendJson(response, statusCode, { error: statusCode === 500 ? "Internal server error" : error.message });
    }
  });

  server.ready = loadData();
  return server;
}

if (require.main === module) {
  const server = createServer();
  server.ready.then(() => {
    const port = Number(process.env.PORT) || 3000;
    server.listen(port, () => console.log(`Skill Bridge is running at http://localhost:${port}`));
  }).catch(error => {
    console.error("Could not initialize Skill Bridge storage:", error);
    process.exitCode = 1;
  });
}

module.exports = { createServer };
