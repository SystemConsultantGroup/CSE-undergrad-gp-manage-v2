module.exports = function workPhaseLabel(phase) {
  return String(phase || '')
    .replace(/^신청서(?=$|\s)/, '지도교수신청서')
    .replace(/^(서약서(?: 및 |\s*\/\s*)|)제안서(?=$|\s)/, '$1제안서/연구논문작품신청서');
};
