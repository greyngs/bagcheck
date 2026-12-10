/**
 * The look of the HTML view: a medicine package leaflet. White sheet, black ink, one red kept for what runs on
 * its own and what is lost, grey for what the user already has. System faces only: the page loads nothing.
 */
export const STYLE = `
:root{--ink:#121418;--ink-2:#3d424a;--grey:#686d76;--hair:#d3d7dc;--table:#e7e9ec;--sheet:#fff;--red:#c0001a;--red-wash:#fbeef0;
--sans:"Helvetica Neue",Helvetica,Arial,system-ui,sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
*{box-sizing:border-box}
html{background:var(--table);color:var(--ink);font:15px/1.5 var(--sans);-webkit-text-size-adjust:100%}
body{margin:0;padding:32px 16px 64px}
.sheet{position:relative;isolation:isolate;max-width:1120px;margin:0 auto;background:var(--sheet);padding:40px 56px 56px;box-shadow:0 1px 2px rgb(18 20 24/.08),0 12px 32px rgb(18 20 24/.08)}
.sheet::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;
background:linear-gradient(90deg,transparent calc(33.333% - 12px),rgb(18 20 24/.022) 33.333%,rgb(255 255 255/0) calc(33.333% + 12px),transparent calc(66.666% - 12px),rgb(18 20 24/.022) 66.666%,rgb(255 255 255/0) calc(66.666% + 12px))}
.top{display:flex;justify-content:space-between;gap:4px 16px;border-bottom:3px solid var(--ink);padding-bottom:8px;font-size:15px;font-weight:700}
.top span:last-child{color:var(--ink-2);font-weight:400}
h1{font-size:44px;line-height:1.05;letter-spacing:-.02em;margin:28px 0 6px;overflow-wrap:anywhere}
.sub{color:var(--ink-2);margin:0;font-size:14px}
.sub code{font-size:12.5px}
code,.path{font-family:var(--mono);font-size:12.5px;overflow-wrap:anywhere}
.intro{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:40px;margin-top:28px}
.readme{border:2px solid var(--ink);padding:16px 20px}
.readme h2{font-size:15px;margin:0 0 8px}
.readme ul,.contents ol{margin:0;padding-left:20px}
.readme li{margin:2px 0}
.contents h2{font-size:15px;margin:0 0 8px}
.contents a{color:var(--ink);text-decoration:none;border-bottom:1px solid var(--hair)}
.contents a:hover{border-bottom-color:var(--ink)}
.contents a:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
section{margin-top:56px}
section>h2{font-size:22px;line-height:1.2;margin:0 0 20px;padding-top:12px;border-top:2px solid var(--ink);display:flex;gap:12px}
section>h2 .n{min-width:1.6em}
h3{font-size:15px;margin:28px 0 8px}
p{margin:0 0 12px;max-width:72ch}
.verdict{font-size:21px;line-height:1.4;max-width:none;margin-bottom:0}
.verdict b{font-weight:700}
.verdict .red{color:var(--red);font-weight:700}
.two{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:40px}
.two.wide{grid-template-columns:minmax(0,5fr) minmax(0,7fr)}
ul.note{margin:0 0 12px;padding-left:20px}
table{border-collapse:collapse;width:100%;font-size:14px}
th{text-align:left;font-size:11.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-2);font-weight:700;padding:6px 10px 6px 0;border-bottom:1.5px solid var(--ink)}
td{padding:7px 10px 7px 0;border-bottom:1px solid var(--hair);vertical-align:top}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td.bar{width:34%}
td.bar svg{display:block;width:100%;height:10px}
.note{color:var(--ink-2);font-size:13px}
.muted{color:var(--grey)}
.dots{margin:8px 0 4px}
.dots svg{display:block;width:100%;height:auto}
.legend{display:flex;flex-wrap:wrap;gap:6px 20px;font-size:13px;color:var(--ink-2);margin:6px 0 0;padding:0;list-style:none}
.legend li{display:flex;align-items:center;gap:6px}
.legend svg{width:10px;height:10px}
.red-b{color:var(--red);font-weight:700}
.warnbox{border:2px solid var(--ink);padding:18px 24px 6px;margin:4px 0 8px}
.warnbox>h3:first-child{margin-top:0;display:flex;align-items:center;gap:8px;color:var(--red)}
.warnbox>h3 svg{width:16px;height:14px;flex:none}
.flag{display:inline-block;font-size:11.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;padding:1px 6px;margin:1px 4px 1px 0;border:1px solid var(--ink-2);color:var(--ink-2);white-space:nowrap}
.flag.red{border-color:var(--red);color:var(--red);background:var(--red-wash)}
.quote{margin:4px 0 0;padding-left:12px;border-left:1px solid var(--grey);color:var(--ink-2);font-size:13.5px}
.review{font-size:11.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--ink-2)}
.route{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));border-top:1.5px solid var(--ink)}
.stop{padding:12px 14px 16px 0;border-right:1px solid var(--hair);margin-right:14px}
.stop:last-child{border-right:0;margin-right:0}
.stop h3{margin:0 0 4px;font-size:14px;display:flex;gap:8px;align-items:baseline}
.stop h3 .n{font-variant-numeric:tabular-nums;color:var(--ink-2);font-weight:400}
.stop>p{font-size:12.5px;color:var(--ink-2);margin-bottom:12px}
.side{margin:0 0 12px;padding:0;list-style:none}
.side>li{margin:0 0 8px;font-size:13px;line-height:1.35}
.side .k{display:block;font-weight:700}
.side .w{display:block;font-family:var(--mono);font-size:11px;color:var(--grey);overflow-wrap:anywhere}
.side.yours .k{color:var(--grey)}
.side.theirs>li{padding-left:8px;border-left:1px solid var(--ink)}
.sidehead{font-size:11px;letter-spacing:.06em;text-transform:uppercase;font-weight:700;margin:0 0 6px}
.sidehead.yours{color:var(--grey)}
.empty{font-size:12.5px;color:var(--grey);margin:0 0 12px}
.foot{margin-top:56px;padding-top:12px;border-top:1px solid var(--ink);font-size:12.5px;color:var(--ink-2);display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}
@media (max-width:860px){
.sheet{padding:28px 20px 40px}.sheet::before{display:none}
h1{font-size:34px}.intro,.two,.two.wide{grid-template-columns:minmax(0,1fr);gap:24px}
.route{grid-template-columns:minmax(0,1fr)}.stop{border-right:0;margin-right:0;border-bottom:1px solid var(--hair);padding-right:0}
.bar{display:none}.top{flex-direction:column}.verdict{font-size:18px}
}
@media print{html{background:#fff}body{padding:0}.sheet{box-shadow:none;max-width:none;padding:0}.sheet::before{display:none}section{break-inside:avoid-page}}
`;
