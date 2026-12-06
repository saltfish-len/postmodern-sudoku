// Image lightbox.
(function () {
  var lb = document.createElement('div');
  lb.className = 'lightbox'; lb.setAttribute('role', 'dialog'); lb.setAttribute('aria-modal', 'true'); lb.setAttribute('aria-label', 'Enlarged image');
  lb.innerHTML = '<button class="lightbox-close" aria-label="Close">×</button><img alt=""><div class="lightbox-cap"></div>';
  document.body.appendChild(lb);
  var big = lb.querySelector('img'), cap = lb.querySelector('.lightbox-cap'), closeBtn = lb.querySelector('.lightbox-close'), last = null;
  function close() { lb.classList.remove('open'); big.removeAttribute('src'); if (last) last.focus(); }
  document.querySelectorAll('.zoomable img').forEach(function (img) {
    img.tabIndex = 0; img.setAttribute('role', 'button'); img.setAttribute('aria-label', 'Enlarge image: ' + img.alt);
    function open() {
      last = img; big.src = img.currentSrc || img.src; big.alt = img.alt;
      var fc = img.closest('figure').querySelector('figcaption'); cap.textContent = fc ? fc.textContent : '';
      lb.classList.add('open'); closeBtn.focus();
    }
    img.addEventListener('click', open);
    img.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  });
  closeBtn.addEventListener('click', close);
  lb.addEventListener('keydown', function (e) { if (e.key === 'Tab') { e.preventDefault(); closeBtn.focus(); } });
  lb.addEventListener('click', function (e) { if (e.target === lb) close(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && lb.classList.contains('open')) close(); });
})();
