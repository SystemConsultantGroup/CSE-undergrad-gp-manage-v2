const { createHash } = require('node:crypto');

function normalize(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase();
}

module.exports = function preparePassword(attributes, input, existingUser, { requireChange = false } = {}) {
  delete attributes.password_valid;
  if (input === undefined || input === '') {
    if (!existingUser) return '비밀번호를 입력해야 합니다.';
    delete attributes.password;
    return null;
  }

  if (
    typeof input !== 'string' ||
    Array.from(input).length < 8 ||
    !/[a-z]/i.test(input) ||
    !/[0-9]/.test(input) ||
    !/[!-\/:-@\[-\x60{-~]/.test(input)
  ) {
    return '비밀번호는 영문자, 숫자, 특수문자를 모두 포함해 8자 이상이어야 합니다.';
  }

  const normalized = normalize(input);
  const ids = [attributes.ids, existingUser?.ids].map(normalize);
  if (ids.some((id) => id && normalized.includes(id))) {
    return '비밀번호에 아이디를 포함할 수 없습니다.';
  }

  attributes.password = createHash('sha256').update(input).digest('hex');
  attributes.password_valid = !existingUser || !requireChange;
  return null;
};
