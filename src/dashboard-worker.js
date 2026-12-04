const dashboard = new URL(self.registration.scope);

function unavailablePage() {
  return new Response(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Local Agent Bridge — 连接已断开</title>
<main>
  <h1>控制面板连接已断开</h1>
  <p>在当前对话中说「打开 Bridge 控制面板」，即可重新启动服务并更新这个标签。</p>
  <p><a href="">重试当前地址</a></p>
</main>
</html>`, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    }
  });
}

self.addEventListener('fetch', event => {
  const {request} = event;
  if (request.mode !== 'navigate' || request.method !== 'GET' || request.url !== dashboard.href) return;
  event.respondWith(fetch(request).then(response => {
    if (response.ok && response.headers.get('X-Local-Agent-Bridge') === 'dashboard') return response;
    return unavailablePage();
  }, unavailablePage));
});
