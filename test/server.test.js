const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createServer } = require("../server");

const profile = (name, teach, learn) => ({
  name,
  profilePic: "",
  location: "Remote",
  teachCategory: "Programming",
  teach,
  teachLevel: "Expert",
  learnCategory: "Design",
  learn,
  learnLevel: "Beginner"
});

async function startTestServer(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "skillbridge-test-"));
  const server = createServer({ dataFile: path.join(directory, "store.json"), ...options });
  await server.ready;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { baseUrl, dataFile: path.join(directory, "store.json") };
}

async function request(baseUrl, route, options = {}, cookie) {
  const headers = { ...(options.headers || {}) };
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${baseUrl}${route}`, { ...options, headers });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

function json(method, body) {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

test("the server hosts the frontend and exposes a health endpoint", async t => {
  const { baseUrl } = await startTestServer(t);
  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(await page.text(), /Skill Bridge/);
  assert.deepEqual((await request(baseUrl, "/api/health")).body, { status: "ok" });
});

test("profiles can be created, searched, matched, updated, and deleted", async t => {
  const { baseUrl } = await startTestServer(t);
  assert.equal((await request(baseUrl, "/api/users", json("POST", { name: "Incomplete" }))).status, 400);
  const first = await request(baseUrl, "/api/users", json("POST", profile("Ada", "JavaScript", "Figma")));
  const second = await request(baseUrl, "/api/users", json("POST", profile("Grace", "Figma", "JavaScript")));

  assert.equal(first.status, 201);
  assert.ok(first.body.id);
  assert.equal((await request(baseUrl, "/api/users?search=ada")).body.length, 1);
  assert.equal((await request(baseUrl, `/api/users/${first.body.id}/matches`)).body[0].id, second.body.id);

  const updated = await request(baseUrl, `/api/users/${first.body.id}`, json("PUT", profile("Ada Lovelace", "JavaScript", "Figma")));
  assert.equal(updated.body.name, "Ada Lovelace");
  assert.equal((await request(baseUrl, `/api/users/${first.body.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await request(baseUrl, `/api/users/${first.body.id}`)).status, 405);
});

test("messages and certificates are validated, persisted, and removed with their profile", async t => {
  const { baseUrl } = await startTestServer(t);
  const created = await request(baseUrl, "/api/users", json("POST", profile("Lin", "Python", "UX")));
  const userId = created.body.id;

  assert.equal((await request(baseUrl, `/api/users/${userId}/messages`, json("POST", { text: "  Hello!  " }))).body.text, "Hello!");
  assert.equal((await request(baseUrl, `/api/users/${userId}/messages`)).body.length, 1);
  assert.equal((await request(baseUrl, `/api/users/${userId}/messages`, json("POST", { text: " " }))).status, 400);

  const certificate = await request(baseUrl, "/api/certificates", json("POST", { userId, skill: "Python" }));
  assert.equal(certificate.status, 201);
  assert.equal((await request(baseUrl, "/api/certificates")).body.length, 1);

  await request(baseUrl, `/api/users/${userId}`, { method: "DELETE" });
  assert.equal((await request(baseUrl, "/api/certificates")).body.length, 0);
  assert.equal((await request(baseUrl, `/api/users/${userId}/messages`)).status, 404);
});

test("session logs validate participants and are removed when a profile is deleted", async t => {
  const { baseUrl } = await startTestServer(t);
  const teacher = await request(baseUrl, "/api/users", json("POST", profile("Teacher", "Python", "UX")));
  const learner = await request(baseUrl, "/api/users", json("POST", profile("Learner", "UX", "Python")));
  const session = {
    teacherId: teacher.body.id,
    learnerId: learner.body.id,
    skill: "Python basics",
    durationMinutes: 45,
    sessionDate: "2026-11-30T12:00:00.000Z",
    notes: "Covered variables"
  };

  assert.equal((await request(baseUrl, "/api/sessions", json("POST", session))).status, 201);
  assert.equal((await request(baseUrl, "/api/sessions", json("POST", { ...session, durationMinutes: 0 }))).status, 400);
  assert.equal((await request(baseUrl, "/api/sessions", json("POST", { ...session, notes: 12 }))).status, 400);
  assert.equal((await request(baseUrl, "/api/sessions")).body[0].skill, "Python basics");

  await request(baseUrl, `/api/users/${teacher.body.id}`, { method: "DELETE" });
  assert.equal((await request(baseUrl, "/api/sessions")).body.length, 0);
});

test("safety reports accept the supported categories without exposing report details", async t => {
  const { baseUrl } = await startTestServer(t);
  const reporter = await request(baseUrl, "/api/users", json("POST", profile("Reporter", "Python", "UX")));
  const reported = await request(baseUrl, "/api/users", json("POST", profile("Reported", "UX", "Python")));
  const payload = {
    reporterId: reporter.body.id,
    reportedUserId: reported.body.id,
    category: "Harassment or bullying",
    details: "Repeated unwanted messages.",
    occurredAt: null
  };

  const response = await request(baseUrl, "/api/reports", json("POST", payload));
  assert.equal(response.status, 201);
  assert.equal(response.body.status, "received");
  assert.equal((await request(baseUrl, "/api/reports")).status, 405);
  assert.equal((await request(baseUrl, "/api/reports", json("POST", { ...payload, category: "Something else" }))).status, 400);
  assert.equal((await request(baseUrl, "/api/reports", json("POST", { ...payload, occurredAt: 12 }))).status, 400);
});

test("student marksheets are private and administrators can review them", async t => {
  const { baseUrl } = await startTestServer(t, {
    adminCredentials: { email: "admin@example.com", password: "admin-password-that-is-long" }
  });
  assert.equal((await request(baseUrl, "/api/marksheets")).status, 401);
  const crossOriginRegistration = await request(baseUrl, "/api/auth/register", {
    ...json("POST", {
      name: "Blocked",
      email: "blocked@example.com",
      password: "long-enough-password"
    }),
    headers: {
      "Content-Type": "application/json",
      Origin: "http://attacker.example"
    }
  });
  assert.equal(crossOriginRegistration.status, 403);

  const student = await request(baseUrl, "/api/auth/register", json("POST", {
    name: "Student One",
    email: "student@example.com",
    password: "student-password-that-is-long"
  }));
  assert.equal(student.status, 201);
  assert.equal(student.body.account.role, "student");
  assert.equal("passwordHash" in student.body.account, false);
  const studentCookie = student.headers.get("set-cookie").split(";")[0];

  const invalidFileForm = new FormData();
  invalidFileForm.append("file", new Blob(["not a PDF"]), "marksheet.pdf");
  assert.equal((await request(baseUrl, "/api/marksheets", { method: "POST", body: invalidFileForm }, studentCookie)).status, 400);

  const maximumFile = Buffer.alloc(5 * 1024 * 1024, 65);
  maximumFile.write("%PDF-1.7\n", 0, "ascii");
  const maximumForm = new FormData();
  maximumForm.append("file", new Blob([maximumFile], { type: "application/pdf" }), "maximum.pdf");
  const maximumUpload = await request(baseUrl, "/api/marksheets", { method: "POST", body: maximumForm }, studentCookie);
  assert.equal(maximumUpload.status, 201);
  assert.equal(maximumUpload.body.sizeBytes, 5 * 1024 * 1024);
  await request(baseUrl, `/api/marksheets/${maximumUpload.body.id}`, { method: "DELETE" }, studentCookie);

  const oversizedForm = new FormData();
  oversizedForm.append("file", new Blob([Buffer.concat([maximumFile, Buffer.from("A")])]), "oversized.pdf");
  assert.equal((await request(baseUrl, "/api/marksheets", { method: "POST", body: oversizedForm }, studentCookie)).status, 413);

  const form = new FormData();
  form.append("file", new Blob(["%PDF-1.7\nprivate marksheet"], { type: "application/pdf" }), "marksheet.pdf");
  const uploaded = await request(baseUrl, "/api/marksheets", { method: "POST", body: form }, studentCookie);
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.status, "pending");
  assert.equal((await fetch(`${baseUrl}/api/marksheets/${uploaded.body.id}/file`)).status, 401);
  assert.equal((await request(baseUrl, "/api/admin/marksheets", {}, studentCookie)).status, 403);

  const otherStudent = await request(baseUrl, "/api/auth/register", json("POST", {
    name: "Student Two",
    email: "student2@example.com",
    password: "another-student-password"
  }));
  const otherCookie = otherStudent.headers.get("set-cookie").split(";")[0];
  assert.equal((await request(baseUrl, "/api/marksheets", {}, otherCookie)).body.length, 0);
  assert.equal((await fetch(`${baseUrl}/api/marksheets/${uploaded.body.id}/file`, {
    headers: { Cookie: otherCookie }
  })).status, 403);

  const adminLogin = await request(baseUrl, "/api/auth/login", json("POST", {
    email: "admin@example.com",
    password: "admin-password-that-is-long"
  }));
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.headers.get("set-cookie").split(";")[0];
  const queue = await request(baseUrl, "/api/admin/marksheets", {}, adminCookie);
  assert.equal(queue.status, 200);
  assert.equal(queue.body.length, 1);
  const document = await fetch(`${baseUrl}/api/marksheets/${uploaded.body.id}/file`, {
    headers: { Cookie: adminCookie }
  });
  assert.equal(document.status, 200);
  assert.match(document.headers.get("content-type"), /application\/pdf/);

  const reviewed = await request(baseUrl, `/api/admin/marksheets/${uploaded.body.id}/review`, json("POST", {
    status: "rejected",
    reason: "Please upload a clearer scan."
  }), adminCookie);
  assert.equal(reviewed.body.status, "rejected");
  const ownSubmissions = await request(baseUrl, "/api/marksheets", {}, studentCookie);
  assert.equal(ownSubmissions.body[0].reviewReason, "Please upload a clearer scan.");
  assert.equal((await request(baseUrl, `/api/marksheets/${uploaded.body.id}`, { method: "DELETE" }, otherCookie)).status, 403);
  assert.equal((await request(baseUrl, `/api/marksheets/${uploaded.body.id}`, { method: "DELETE" }, studentCookie)).status, 200);
  assert.equal((await request(baseUrl, "/api/marksheets", {}, studentCookie)).body.length, 0);
});

test("profiles remain available after the server restarts", async t => {
  const { baseUrl, dataFile } = await startTestServer(t);
  await request(baseUrl, "/api/users", json("POST", profile("Katherine", "Rust", "Piano")));

  const restartedServer = createServer({ dataFile });
  await restartedServer.ready;
  restartedServer.listen(0, "127.0.0.1");
  await once(restartedServer, "listening");
  t.after(() => new Promise((resolve, reject) => restartedServer.close(error => error ? reject(error) : resolve())));

  const restartedUrl = `http://127.0.0.1:${restartedServer.address().port}`;
  const response = await request(restartedUrl, "/api/users");
  assert.equal(response.body.length, 1);
  assert.equal(response.body[0].name, "Katherine");
});
