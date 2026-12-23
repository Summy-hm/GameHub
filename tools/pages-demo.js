/* GitHub Pages 静态预览：没有后端，给 /api/* 兜底，避免页面卡在“正在加载” */
(function () {
  if (!/github\.io$/.test(location.hostname)) return;
  function canned(path) {
    if (/^\/api\/games(\?|$)/.test(path)) return { ok: true, games: [], total: 0, page: 1, pageSize: 48, hasMore: false };
    if (/^\/api\/me$/.test(path)) return { ok: false, message: '静态预览：登录需要后端 server.js' };
    if (/^\/api\/tags/.test(path)) return { ok: true, tags: [] };
    if (/^\/api\/config/.test(path)) return { ok: true, config: {} };
    return { ok: false, message: '静态预览：这个操作需要后端 server.js' };
  }
  var orig = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var path = url.replace(location.origin, '');
    if (path.indexOf('/api/') !== 0) return orig.apply(this, arguments);
    return orig.apply(this, arguments).then(function (r) {
      if (r.ok) return r;
      return fake(path);
    }).catch(function () { return fake(path); });
  };
  function fake(path) {
    var status = /^\/api\/me$/.test(path) ? 401 : 200;
    return new Response(JSON.stringify(canned(path)), {
      status: status,
      headers: { 'Content-Type': 'application/json' }
    });
  }
})();
