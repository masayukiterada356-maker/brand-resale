"""public/ のファイルを1つのWorkerスクリプト(build/worker.js)にまとめる。
Cloudflareの静的アセット機能を使わず、Workerに埋め込んで配信するため。"""
import base64, json, os, re
here = os.path.dirname(os.path.abspath(__file__))
pub = os.path.join(here, "public")
types = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".webmanifest": "application/manifest+json", ".png": "image/png"}
files = {}
for f in sorted(os.listdir(pub)):
    ext = os.path.splitext(f)[1]
    files["/" + f] = {"t": types[ext], "b": base64.b64encode(open(os.path.join(pub, f), "rb").read()).decode()}
files["/"] = files["/index.html"]
js = "const F=" + json.dumps(files) + """;
function dec(b){const s=atob(b);const u=new Uint8Array(s.length);for(let i=0;i<s.length;i++)u[i]=s.charCodeAt(i);return u;}
export default{async fetch(req){const p=new URL(req.url).pathname;const f=F[p];
 if(!f)return new Response("Not found",{status:404});
 return new Response(dec(f.b),{headers:{"content-type":f.t,"cache-control":p.endsWith(".png")?"public, max-age=86400":"no-cache","x-content-type-options":"nosniff"}});}};
"""
os.makedirs(os.path.join(here, "build"), exist_ok=True)
open(os.path.join(here, "build", "worker.js"), "w").write(js)
html = open(os.path.join(pub, "index.html"), encoding="utf-8").read()
print("built version", re.search(r'const VERSION = "([^"]+)"', html).group(1))
