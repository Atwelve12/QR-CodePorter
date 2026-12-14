import { describe, expect, it } from 'vitest';
import { describeTurn, parseTurnInput } from '../src/lib/turn';

describe('TURN 配置解析', () => {
  it('支持一个或多个地址，空格/逗号分隔', () => {
    const config = parseTurnInput({ urls: 'turn:a.example:3478 turns:b.example:5349' });
    expect(config?.urls).toEqual(['turn:a.example:3478', 'turns:b.example:5349']);
  });

  it('保留用户名与密码', () => {
    const config = parseTurnInput({ urls: 'turn:a:3478', username: ' user ', credential: ' pass ' });
    expect(config).toEqual({ urls: ['turn:a:3478'], username: 'user', credential: 'pass' });
  });

  it('空输入视为未配置', () => {
    expect(parseTurnInput({ urls: '   ' })).toBeNull();
  });

  it('拒绝 http/https 等非 TURN 协议', () => {
    expect(() => parseTurnInput({ urls: 'https://turn.example.com' })).toThrow(/turn:/);
  });

  it('拒绝超过六个地址', () => {
    const urls = Array.from({ length: 7 }, (_, index) => `turn:r${index}.example:3478`).join(' ');
    expect(() => parseTurnInput({ urls })).toThrow(/最多/);
  });

  it('拒绝过长的账号信息', () => {
    expect(() =>
      parseTurnInput({ urls: 'turn:a:1', username: 'x'.repeat(101) }),
    ).toThrow(/过长/);
  });

  it('给界面用的描述文案', () => {
    expect(describeTurn(null)).toContain('未启用');
    expect(describeTurn({ urls: ['turn:relay.example.com:3478'] })).toContain('relay.example.com');
  });
});
