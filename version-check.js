"use strict";
const valid = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
async function checkVersion({revision, fetchImpl = fetch}) {
  try {
    const response = await fetchImpl("https://api.github.com/repos/nbbk/inbox-harbor/commits/main", {
      redirect: "error", signal: AbortSignal.timeout(6500),
      headers: { "User-Agent": "InboxHarbor-version-check", Accept: "application/vnd.github+json" }
    });
    if (response.status !== 200) return {status:"unavailable"};
    const {sha} = await response.json();
    if (!valid(sha)) return {status:"unavailable"};
    return {latest:sha, status:!valid(revision) ? "unknown" : revision === sha ? "current" : "available"};
  } catch { return {status:"unavailable"}; }
}

function registerVersion(app) {
  const value = process.env.INBOXHARBOR_REVISION;
  const info = {version:require("./package.json").version, revision:valid(value) ? value : null};
  let cached, pending;
  app.get("/api/v1/system/version", async (req,res) => {
    res.set("Cache-Control","no-store");
    if (req.user?.role !== "owner") return res.status(403).json({success:false,message:"仅 Owner 可查看版本"});
    if (req.query.check !== "1") return res.json({success:true,...info});
    if (!cached || Date.now() - cached.checkedAt >= 60000) {
      pending ??= checkVersion(info).then(result => {
        cached = {...result, checkedAt:Date.now()};
        pending = null;
      });
      await pending;
    }
    res.json({success:true,...info,...cached});
  });
}
module.exports = {checkVersion, registerVersion};
