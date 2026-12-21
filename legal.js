const POLICY_VERSION = '2026-12-16';
const { meta } = require('./settings-meta');
const DEFAULT_CONTACT_EMAIL = 'nianbaa@gmail.com';
function readLegalSettings(auth) {
  return { operatorName: auth.setting('legal_operator_name', ''), contactEmail: auth.setting('legal_contact_email', DEFAULT_CONTACT_EMAIL), updatedAt: auth.setting('legal_updated_at', '') };
}
function validateLegalSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('公开信息格式无效');
  const { operatorName, contactEmail } = body;
  if (typeof operatorName !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(operatorName) || [...operatorName.trim()].length > 100) throw new Error('运营者名称最多 100 个字符，不能包含控制字符');
  if (typeof contactEmail !== 'string' || contactEmail.length > 254 || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(contactEmail.trim())) throw new Error('请填写有效的公开联系邮箱');
  return { operatorName: operatorName.trim(), contactEmail: contactEmail.trim() };
}
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function renderLegalPage(kind, settings, siteName) {
  const name = escapeHtml(siteName), operator = escapeHtml(settings.operatorName || '本部署站点运营者（Owner）');
  const email = escapeHtml(settings.contactEmail), contact = '<a href="mailto:' + email + '">' + email + '</a>';
  const privacy = kind === 'privacy', title = privacy ? '隐私权政策' : '服务条款';
  const sections = privacy ? [
    ['适用范围与运营者', '<p>本政策说明 ' + name + ' 如何处理您的个人信息和邮件数据。本服务是基于 InboxHarbor（收件港）部署的多邮箱管理工作台，提供 Google / Microsoft 邮箱授权、邮件同步、检索分类、验证码提取、可选发信与通知功能。</p><p>本部署运营者：' + operator + '。隐私、访问、更正、删除及投诉联系邮箱：' + contact + '。软件源代码作者不因此自动成为本部署的数据运营者。</p>'],
    ['我们访问和保存哪些数据', '<ul><li>站点账号：注册邮箱、角色、密码的不可逆哈希、登录会话（含登录、最近访问和到期时间，以及从浏览器标识推断的浏览器与系统类别，用于识别并管理登录设备。设备标签随对应会话记录删除）、可选双重验证的加密密钥、已使用的动态码时间步、恢复码的校验数据，以及必要的安全与操作审计记录。</li><li>连接邮箱：邮箱地址、服务商、授权范围、OAuth 访问令牌与刷新令牌、同步游标、时间和错误状态。您确认的别名、网站域名与备注会加密保存在本站，用于整理邮箱关联，解绑对应邮箱时从当前数据库删除。选择 IMAP 时会加密保存应用专用密码或授权码及服务器信息，用于自动收信和您开启的 SMTP 发信。请仅在信任运营者时使用，可在服务商处撤销专用密码。本服务不要求您提供 Google 或 Microsoft 邮箱的登录密码。</li><li>邮件：设置稍后提醒时，本站保存关联邮件标识和到期时间，用于跨设备展示提醒，完成或移入回收站时清除。邮件数据包括发件人、收件人和抄送、主题、时间、正文文本与摘要、附件元信息、正文中的验证码和链接，以及分类、收藏、置顶、已读等本服务内状态。当您读取或下载附件时，服务器会从原邮箱获取邮件或附件并在内存中临时处理，不将附件文件持久保存到本站。下载的文件由您的设备保存。需要发送邮件时，还会处理您填写的收件人、主题和正文。</li><li>通知与偏好：您填写的通知接收地址、机器人或接口凭据、SMTP 凭据、过滤规则、静默时段、投递记录和共享链接。请勿在公开联系邮箱或运营者名称中填写密码、密钥等秘密。</li></ul>'],
    ['处理目的与授权范围', '<p>数据仅用于您使用的邮件管理、同步、搜索、分类、验证码识别、发送、通知及必要的安全维护。分类与验证码提取使用程序规则，不把邮件提交给通用人工智能模型训练。</p><p>Google 默认请求 gmail.readonly 和邮箱身份信息；仅在您主动开启发信并重新授权时请求 gmail.send。Microsoft 请求身份信息、offline_access 与 Mail.Read；可选发信请求 Mail.Send。最终范围以服务商授权页面为准。刷新令牌用于您离线时继续同步，不表示永久授权，您或服务商都可能撤销授权。</p><p>本站对 Google API 数据的使用和向其他应用的转移遵守 <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noreferrer">Google API Services User Data Policy</a>，包括 Limited Use 要求。不会出售 Google 用户数据，或将其用于广告定向、信用评估或训练通用人工智能模型。人工访问仅限取得您明确同意的支持、安全调查、遵守法律等该政策允许的情形。</p>'],
    ['第三方服务与共享链接', '<p>同步与发信会与您选择的 IMAP/SMTP 邮箱服务器、Google Gmail API 或 Microsoft Graph 通信。如主动开启后台提醒，本站加密保存与登录会话绑定的浏览器订阅地址，关闭后删除该会话绑定。浏览器推送服务（Google、Mozilla 或 Apple）会接收空载荷请求，可获知订阅标识、投递时间、服务器 IP 和运营者公开联系邮箱，不会收到邮件内容。您启用通知后，所选 Telegram、Bark、WxPusher、PushPlus、Server酱、企业微信、钉钉、ntfy、Gotify、SMTP 或自定义 Webhook 接收方默认仅收到站点名称、新邮件提示及站点入口。您可按渠道确认发送账户、发件人、主题、时间及最多 240 字摘要，其中可能包含完整短邮件、验证码等敏感内容。另选免登录链接时会向接收方提供邮件全文访问权。切回仅提醒不会撤销旧链接。ntfy 和 Gotify 服务地址由站点运营者指定，令牌用于向对应服务认证。仅启用您信任的渠道，公开主题的订阅者或群聊内其他成员也可能看到通知。</p><p><strong>邮件查看链接免登录、只读，持有有效链接的人可以查看对应邮件内容。</strong>请将链接当作秘密保管。有效期由通知设置控制，您可在个人中心撤销链接。撤销或到期不能收回第三方已经下载、复制或转发的内容。</p><p>本服务不出售邮件或将其用于广告。除完成您选择的功能、经您明确同意或依法必要的情形外，不向无关第三方披露邮件。服务商按自己的政策处理所接收的数据：<a href="https://policies.google.com/privacy" rel="noreferrer">Google 隐私政策</a>、<a href="https://privacy.microsoft.com/privacystatement" rel="noreferrer">Microsoft 隐私声明</a>；通知渠道请查阅相应服务商政策。</p>'],
    ['存储位置与安全', '<p>业务数据保存在运营者部署服务器的数据目录和 SQLite 数据库中；“自托管”不表示数据只保存在您的浏览器或个人电脑。邮件与凭据等业务载荷使用 AES-256-GCM 加密，账号标识、时间、状态等部分元数据并非全库加密。站点登录密码使用哈希保存。</p><p>这不是端到端加密：服务器必须解密数据才能同步和展示邮件，掌握服务器及主密钥的运营者具有访问能力。普通用户的业务数据按用户隔离。运营者负责 HTTPS、服务器权限、主密钥与备份安全，并将人员访问限制在必要范围内。无法承诺任何系统绝无安全风险。</p><p>服务器、备份及您选择的第三方服务可能位于不同国家或地区；具体部署位置和备份安排请通过本页联系方式查询，不能仅从邮箱服务商推断存储地点。</p>'],
    ['保留期限与删除', '<p>邮件归档、账号配置和操作记录按功能需要保留，直至您删除、注销，或运营者依据实际维护与法定义务清理。本版本未为全部数据设置统一的固定天数自动清理期限；同步处理中的数量限制不会自动清理数据库中已经归档的旧邮件。请主动管理归档，并勿将本站作为唯一邮件备份。</p><ul><li>在邮件中心删除邮件或清空归档会将邮件移入本站回收站，原分享链接失效。回收站默认不自动清空，邮件内容仍加密保存在本站并纳入数据库备份。您可在回收站确认永久删除。站点所有者可为全部用户启用回收站保留期限，按移入时间计算，满期后系统会分批永久清除在线回收站副本。请在回收站查看当前策略并及时恢复所需邮件。本站会保留去重标识以避免重复同步，已有备份不会随之删除。这些操作不会删除 Google、Microsoft 或其他 IMAP 邮箱中的原邮件，也不会更改原邮箱标签。</li><li>暂停同步或在服务商侧撤回授权，会停止相应后续访问，但不会自动删除本站已经同步的数据。彻底退出时请同时删除本站数据。</li><li>您可在个人中心撤销共享链接。普通用户可自行注销站点账号，需验证当前密码；管理员与 Owner 需联系运营者安排账户终止，不能通过普通用户自助注销流程删除。也可以联系运营者提出访问、更正或删除请求。为保护账号，运营者会核实请求人的身份，但不会索取邮箱密码或完整 OAuth 令牌。</li><li>删除在线数据不等于立即擦除已有备份或第三方通知副本。备份保留和清理安排、必要的安全审计或依法保留例外，由运营者向您说明；第三方副本需向对应服务商申请处理。</li></ul>'],
    ['Cookie、浏览器存储与访问记录', '<p>本服务使用会话 Cookie 保持登录，使用浏览器本地存储和会话存储保存筛选偏好、页面位置和本机提醒开关等体验设置。开启本机提醒后，页面通过登录会话接收新邮件数量。浏览器和操作系统可能在锁屏显示站点名称与数量，不附主题、发件人或正文。这些是登录和界面功能所需，不用于广告追踪。退出登录或清理浏览器数据可能清除部分状态。</p><p>服务器或反向代理可能为运行、安全和排错记录访问时间、IP 地址、请求路径及错误信息。应用首页使用系统字体和本站提供的安装图标。支持的浏览器可注册本站服务工作线程，在无参数首页断网时提供重试提示。该线程不缓存账户、邮件、分享链接或接口响应。已打开页面的内容在断网后可能继续显示。运营者应限制日志内容与保留期限，避免记录邮件正文、密码、令牌和完整共享链接。</p>'],
    ['您的选择、未成年人及政策更新', '<p>您可以选择不连接邮箱、不启用发信或第三方通知。可在 <a href="https://myaccount.google.com/connections" rel="noreferrer">Google 第三方连接</a> 或 <a href="https://account.live.com/consent/Manage" rel="noreferrer">Microsoft 应用授权管理</a> 撤销授权；工作或学校账户还可能需要组织管理员处理。</p><p>本服务面向能够自行管理邮箱并作出有效授权的用户。未成年人应在适用法律要求下取得监护人同意；若发现未经适当授权处理未成年人信息，请联系运营者。</p><p>政策发生实质变化时，运营者应通过站内或适当渠道告知；新增处理目的或权限需要依法另行说明并取得相应授权。联系邮箱：' + contact + '。</p>']
  ] : [
    ['服务与运营者', '<p>' + name + ' 是多邮箱管理工具，支持通过官方 OAuth 连接 Google / Microsoft 邮箱，集中读取、搜索与分类邮件、提取验证码、可选发信及第三方通知。本部署由 ' + operator + ' 运营，联系邮箱为 ' + contact + '。</p><p>请在使用前阅读本条款与<a href="/privacy">隐私权政策</a>。本条款说明服务使用规则，不替代您与邮箱或通知服务商之间的约定。</p>'],
    ['账号与授权', '<p>请仅连接您拥有或有权管理的邮箱，提供真实且可联系的账号信息，妥善保管站点密码、恢复码和共享链接。不要向他人提供账号会话或 OAuth 凭据。发现异常访问时请及时修改站点密码、撤销服务商授权并联系运营者。</p><p>邮箱读取与发送权限分别由您选择并在服务商页面授权。开启发信后，发送行为及收件人由您确认。授权可能因服务商策略、组织规则、密码或安全事件失效，长期同步不能保证永不需要重新授权。</p>'],
    ['合理使用', '<p>不得未经许可访问他人邮箱、窃取验证码、传播恶意程序、发送垃圾邮件、侵犯他人隐私或知识产权，或绕过服务商限流、配额和安全措施。不得利用本站实施违法行为或干扰其他用户正常使用。</p><p>请确保您有权处理、转发或分享邮件及其中涉及的第三方信息。启用通知前核对接收方；公开群聊、第三方机器人和自定义 Webhook 会扩大数据可见范围。</p>'],
    ['数据与共享', '<p>您保留对自己的内容依法享有的权利。您授权本服务在实现您选择的功能所必要的范围内访问、存储、展示和传输这些内容，具体见隐私权政策。</p><p>免登录邮件链接可由持有者访问，撤销不能收回已经复制的内容。删除本站归档不会删除上游原邮件；撤回 OAuth 也不会自动清空本站历史数据。请按隐私政策中的步骤管理和删除数据。</p>'],
    ['可用性与功能限制', '<p>同步和通知受网络、服务商接口、配额、服务器维护及配置影响，可能延迟、中断或失败。分类和验证码提取可能不准确，请以原始邮件为准。本站不应作为紧急通知、唯一备份或对时效有关键要求的唯一渠道。</p><p>运营者应采取合理维护措施，但不承诺连续无故障或符合所有特殊用途。发生数据或服务问题时请及时联系运营者。任何责任限制均以适用法律允许的范围为限，不排除依法不得排除的权利和责任。</p>'],
    ['暂停、终止与注销', '<p>您可停止使用、撤销邮箱授权、停用通知或注销站点账号。若出现滥用、安全风险或法律要求，运营者可采取必要的访问限制；在可行且合法的情况下说明原因并提供联系渠道。结束服务后的数据处理按隐私权政策执行。</p><p>如运营者计划停止服务，应在可行范围内提前通知，并说明数据取回或删除安排。本条款本身不构成固定存储期限、免费期限或付费订阅承诺。</p>'],
    ['第三方、开源软件与更新', '<p>Google、Microsoft 和通知渠道由各自运营者提供，本站与其并非同一服务，不代表取得其背书或通过其全部审核。使用第三方服务还需遵守其条款。</p><p>底层 InboxHarbor 源代码的使用受仓库开源许可证约束；源代码许可与本部署的服务条款分别适用。运营者可因功能、安全或法律变化更新条款，并对实质变化作适当通知，不以页面改动自动扩大邮箱权限。</p>'],
    ['联系与争议处理', '<p>对服务、数据处理或账号限制有疑问，请联系 ' + contact + '，说明相关账号和问题，但请勿发送密码、恢复码、OAuth 令牌或不必要的完整邮件。双方应先尝试沟通解决，依法保留通过适用的投诉和争议解决途径维护权利的权利。</p>']
  ];
  const toc = sections.map(([h], i) => '<a href="#section-' + i + '">' + (i + 1) + '. ' + h + '</a>').join('');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><link rel="icon" href="/site-icon"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><title>' + title + ' · ' + name + '</title><style>*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;min-height:100vh;color:#eef4fb;font:16px/1.85 Inter,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:radial-gradient(720px 300px at 16% 6%,rgba(120,190,255,.28),transparent 65%),radial-gradient(560px 280px at 88% 14%,rgba(238,195,98,.16),transparent 65%),radial-gradient(900px 420px at 52% 112%,rgba(238,195,98,.14),transparent 65%),linear-gradient(180deg,#040a18 0%,#082e63 46%,#0b3d84 74%,#071426 100%);padding:40px 20px 56px}main{max-width:900px;margin:0 auto;padding:36px 42px 30px;background:linear-gradient(160deg,#1a3052,#0d1e36 55%,#0a1830);border:1px solid rgba(255,255,255,.22);border-radius:22px;box-shadow:0 24px 60px rgba(2,8,20,.45),inset 0 1px 0 rgba(255,255,255,.25);}a{color:#f4d89a;text-underline-offset:3px;overflow-wrap:anywhere}a:hover{color:#eec362}a:focus-visible{outline:2px solid #eec362;outline-offset:2px;border-radius:6px}nav.top{display:flex;flex-wrap:wrap;gap:10px}nav.top a{padding:7px 16px;border-radius:999px;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.07);color:#dbe7f5;text-decoration:none;font-size:14px;line-height:1.5}nav.top a:hover{border-color:rgba(238,195,98,.6);color:#fff}nav.top a[aria-current=page]{background:linear-gradient(145deg,#f4d89a,#eec362 55%,#c99b3f);border-color:transparent;color:#231a05;font-weight:650}header{margin-top:26px;padding-bottom:18px;border-bottom:1px solid transparent;background:linear-gradient(90deg,transparent,rgba(238,195,98,.65),transparent) bottom/100% 1px no-repeat}h1{font-size:32px;line-height:1.3;margin:0 0 8px;color:#fff}h2{font-size:20px;line-height:1.45;margin:36px 0 10px;padding-left:12px;border-left:3px solid #eec362;color:#fff}p,li{overflow-wrap:anywhere;color:#d7e4f2}li{margin:10px 0}strong{color:#fff}.meta{color:#a9bfd6;font-size:14px;margin:0}.toc{display:grid;gap:2px;margin-top:22px;padding:16px 20px;border-radius:16px;border:1px solid rgba(255,255,255,.16);background:rgba(4,12,26,.32)}.toc a{padding:5px 10px;border-radius:999px;color:#cfe0f2;text-decoration:none;font-size:15px}.toc a:hover{background:rgba(238,195,98,.14);color:#fff}footer{margin-top:40px;padding-top:20px;border-top:1px solid rgba(238,195,98,.35);color:#a9bfd6;font-size:15px}@media(max-width:600px){body{padding:18px 12px 36px}main{padding:24px 20px 22px;border-radius:18px}h1{font-size:27px}h2{font-size:18px;margin-top:30px}nav.top a{padding:6px 13px}}@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}@media print{body{background:#fff;color:#17324d;padding:0}main{margin:0;max-width:none;border:0;box-shadow:none;background:#fff}h1,h2,strong{color:#17324d}p,li{color:#17324d}a{color:#096d94}.meta,footer{color:#526b7c}nav.top,.toc{display:none}}</style></head><body><main><nav class="top" aria-label="公开页面"><a href="/">' + name + ' 首页 / 登录</a><a href="/privacy" aria-current="' + (privacy ? 'page' : 'false') + '">隐私权政策</a><a href="/terms" aria-current="' + (privacy ? 'false' : 'page') + '">服务条款</a></nav><header><h1>' + title + '</h1><p class="meta">内容版本：' + POLICY_VERSION + (settings.updatedAt ? ' · 运营信息更新：' + escapeHtml(settings.updatedAt.slice(0,10)) : '') + '</p></header><nav class="toc" aria-label="目录">' + toc + '</nav>' + sections.map(([h, content],i) => '<section id="section-' + i + '"><h2>' + (i+1) + '. ' + h + '</h2>' + content + '</section>').join('') + '<footer>联系运营者：' + contact + ' · <a href="/">返回首页</a></footer></main></body></html>';
}
function registerLegalRoutes(app, auth, readSiteName) {
  for (const kind of ['privacy','terms']) app.get('/' + kind, (req,res) => {
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"});
    res.type('html').send(renderLegalPage(kind, readLegalSettings(auth), readSiteName(auth)));
  });
  const path='/api/v1/legal-settings';
  const historyKey='legal_history_v1';
  const digest=value=>require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  function owner(req,res,next){
    res.set('Cache-Control','no-store');
    if(req.user?.role!=='owner')return res.status(403).json({success:false,message:'仅 Owner 可以管理公开运营信息'});
    next();
  }
  function state(){
    const current=readLegalSettings(auth);
    const history=JSON.parse(auth.setting(historyKey,'{}'));
    const hash=digest(current);
    const defaults={operatorName:'',contactEmail:DEFAULT_CONTACT_EMAIL};
    const configured=auth.setting('legal_operator_name')!==null||auth.setting('legal_contact_email')!==null;
    return {success:true,...current,revision:(history.version||'initial')+':'+hash,
      defaults,source:configured?'site':'default',
      meta:meta({source:configured?'site':'default',defaults,updatedAt:current.updatedAt||null}),
      previous:history.digest===hash&&history.previous?validateLegalSettings(history.previous):null};
  }
  app.get(path,owner,(req,res)=>res.json(state()));
  app.put(path,owner,(req,res)=>{
    const {action='save',revision}=req.body||{};
    if(!['save','reset','undo'].includes(action))return res.status(400).json({message:'操作无效'});
    let input;
    try{if(action==='save')input=validateLegalSettings(req.body);}
    catch(error){return res.status(400).json({message:error.message});}
    try{
      auth.db.exec('BEGIN IMMEDIATE');
      const before=state();
      if(before.revision!==revision||(action==='undo'&&!before.previous)){
        auth.db.exec('ROLLBACK');
        return res.status(409).json({code:'LEGAL_CONFLICT',message:'运营信息已变化，请重新读取并核对。'});
      }
      const value=action==='reset'?before.defaults:action==='undo'?before.previous:input;
      if(value.operatorName!==before.operatorName||value.contactEmail!==before.contactEmail){
        auth.setSetting('legal_operator_name',value.operatorName);
        auth.setSetting('legal_contact_email',value.contactEmail);
        auth.setSetting('legal_updated_at',new Date().toISOString());
        auth.setSetting(historyKey,JSON.stringify({version:require('node:crypto').randomUUID(),
          digest:digest(readLegalSettings(auth)),previous:action==='undo'?null:validateLegalSettings(before)}));
        auth.audit(req.user,'instance.legal.updated','instance',null,{action});
      }
      const result=state();
      auth.db.exec('COMMIT');
      res.json(result);
    }catch{
      if(auth.db.isTransaction)auth.db.exec('ROLLBACK');
      res.status(500).json({message:'运营信息保存失败，请重新读取后核对。'});
    }
  });
}
module.exports = { readLegalSettings, validateLegalSettings, renderLegalPage, registerLegalRoutes };
