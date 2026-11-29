const { createHash } = require('node:crypto');
const preparePassword = require('../../lib/password-policy');

describe('preparePassword', () => {
  test.each(['Abcd12!x', 'Example!900102', 'Example!2026123456', 'Example!01012345678'])(
    'accepts and hashes %s',
    (input) => {
      const attributes = { ids: 'User42', name: 'Example', phone: '010-1234-5678' };
      expect(preparePassword(attributes, input)).toBeNull();
      expect(attributes.password).toBe(createHash('sha256').update(input).digest('hex'));
    },
  );

  test.each(['Abcd1!x', 'abcdef!x', '123456!8', 'Abcd1234', '', undefined, null])(
    'rejects a new password that misses a requirement (%s)',
    (input) => {
      const attributes = { ids: 'User42' };
      expect(preparePassword(attributes, input)).toEqual(expect.any(String));
      expect(attributes).not.toHaveProperty('password');
    },
  );

  test.each(['USER42!9', 'xＵｓｅｒ４２!9', 'NEWID!123'])('rejects the stored or submitted ID in %s', (input) => {
    const attributes = { ids: 'NewId' };
    expect(preparePassword(attributes, input, { ids: 'User42' })).toBe('비밀번호에 아이디를 포함할 수 없습니다.');
    expect(attributes).not.toHaveProperty('password');
  });

  test.each(['', undefined])('omits the password from a profile-only update (%s)', (input) => {
    const attributes = { password: input };
    expect(preparePassword(attributes, input, { ids: 'User42' })).toBeNull();
    expect(attributes).not.toHaveProperty('password');
  });
});
