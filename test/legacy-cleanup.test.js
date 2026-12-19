const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("legacy frontend residue is removed and the shell only loads harbor assets", () => {
  assert.equal(fs.existsSync(path.join(root, "public/app.js")), false);
  assert.equal(fs.existsSync(path.join(root, "public/style.css")), false);
  const index = read("public/index.html");
  assert.match(index, /id="harbor-ui"/);
  assert.match(index, /harbor\.css/);
  assert.equal(fs.existsSync(path.join(root, "public/harbor-refine.css")), false);
  assert.doesNotMatch(index, /harbor-refine\.css/);
  assert.match(index, /harbor\.js/);
  assert.doesNotMatch(index, /style\.css|app\.js|app-container|toast-container/);
  assert.doesNotMatch(read("public/harbor.css"), /\.app-container|#toast-container/);
});

test("mock Gmail verification-code path is gone from the server", () => {
  const server = read("server.js");
  assert.doesNotMatch(server, /isMock|mock_gmail|mockCode/);
});

test("docs and help match the code: common endpoint, controlled upgrade, TRUST_PROXY", () => {
  const oauth = read("docs/oauth.md");
  assert.match(oauth, /common/);
  assert.doesNotMatch(oauth, /可选择单租户/);
  const harbor = read("public/harbor.js");
  assert.doesNotMatch(harbor, /\/www\/wwwroot|git pull/);
  assert.match(read("compose.yaml"), /TRUST_PROXY: \$\{TRUST_PROXY:-\}/);
  assert.match(read(".env.example"), /^TRUST_PROXY=$/m);
  assert.match(read("docs/deployment.md"), /TRUST_PROXY=true/);
});

test("test:ui runs every UI spec like CI", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts["test:ui"], "playwright test --reporter=line");
  const config = read("playwright.config.js");
  assert.match(config, /testMatch: '\*\*\/\*\.spec\.js'/);
});
