  var exports = module.exports;
  Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

  var React = require("react");
  var h = React.createElement;

  var PKG = "dsh-genshin-account";
  var PANEL_ID = "genshin";
  var API = "/dsh-genshin-account";
  /** Memoised loader promise for the geetest v3 widget script. */
  var gtScriptPromise = null;
  // Package name == Loader row id == the Config entry this bundle edits.
  var ENTRY_ID = PKG;
  // The plugin's own client context, captured in apply(): the page component is
  // defined at module scope, so it reaches the Config form through this rather
  // than through slot props (which carry only the framework shares).
  var clientCtx = null;

  var SOURCE_LABEL = { miyoushe: "米游社（扫码登录）" };

  /** The plugin has exactly one data source now: the miHoYo record API. */
  var SOURCE_CARD = {
    id: "miyoushe",
    name: "米游社 · 扫码登录",
    badge: "唯一数据源",
    reads: "账号概览 + 全部角色 + 天赋/命座 + 武器 + 圣遗物（含每条副词条与强化值）",
    limits: "读取前需要通过一次 geetest 滑块（官方要求，retcode 1034）；通过后 x-rpc-challenge 会一直复用到过期",
    servers: "国服（cn_gf01 天空岛 / cn_qd01 世界树）",
  };

  /** The three steps the setup pane walks through. */
  var GUIDES = {
    miyoushe: [
      "填国服 UID（1/2 开头天空岛，5 开头世界树）",
      "点「生成二维码」，用手机米游社 App 扫码并在手机上确认——会话就归插件所有了",
      "点「开始验证」拖一次滑块；通过后插件自动换 x-rpc-challenge 并读取角色、武器、圣遗物",
    ],
  };

  var SOURCES = [SOURCE_CARD];


