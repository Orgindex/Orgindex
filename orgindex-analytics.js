(() => {
 const productionHosts = ['www.orgindex.se', 'orgindex.se', 'orgindex.vercel.app'];
 const trackerPath = '/_vercel/insights/script.js';
 if (window.self !== window.top || !productionHosts.includes(location.hostname) || window.orgindexAnalyticsLoaded) return;

 const trackerExists = Array.from(document.scripts).some(script => {
  if (!script.src) return false;
  const url = new URL(script.src, location.href);
  return url.origin === location.origin && url.pathname === trackerPath;
 });
 if (trackerExists) return;

 window.orgindexAnalyticsLoaded = true;
 window.va = window.va || function () { (window.vaq = window.vaq || []).push(arguments); };
 const tracker = document.createElement('script');
 tracker.src = trackerPath;
 tracker.defer = true;
 document.head.appendChild(tracker);
})();
