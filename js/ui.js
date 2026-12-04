/* Small shared UI helpers */
(function () {
  'use strict';

  // sliders: the filled part of the track follows the value (the css reads --p)
  function paint(range) {
    var min = +range.min || 0, max = range.max === '' ? 100 : +range.max;
    var p = max > min ? (range.value - min) / (max - min) * 100 : 0;
    range.style.setProperty('--p', Math.max(0, Math.min(100, p)) + '%');
  }
  document.addEventListener('input', function (e) {
    if (e.target && e.target.type === 'range') paint(e.target);
  }, true);

  window.TLUi = { paint: paint };
})();
