/**
 * #344 对象面：describeFailureStack — 保 stack + 有界 + 脱敏 + 永不抛。
 * R0→R3：统一流水线（标记在第二遍脱敏前并入；|out|≤STACK_MAX；两分支共用）。
 */
import { afterAll, describe, expect, test, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractConsoleCalls,
  isObjectFaceBareArgs,
  isObjectFaceDebtAllowed,
  lineOf,
  OBJECT_FACE_DEBT_ISSUE,
  OBJECT_FACE_DEBT_NEEDLES,
} from './support/log-face-scan.ts';

// redact → config 进程级校验；须在动态 import 前写入
process.env.DOMAIN = 'test.example';
process.env.API_KEYS = 'admin-key';
process.env.IMAP_USER = 'agent@test.example';
process.env.IMAP_PASS = 'imap-secret';
process.env.SMTP_USER = 'agent@test.example';
process.env.SMTP_PASS = 'smtp-secret';
process.env.TASK_SIGNING_SECRET = '01234567890123456789012345678901';
process.env.WEBHOOK_SIGNING_SECRET = '01234567890123456789012345678901';
const DATA_DIR_344 = mkdtempSync(join(tmpdir(), 'oae-344-'));
process.env.DATA_DIR = DATA_DIR_344;

const {
  describeFailure,
  describeFailureStack,
  escapeLine,
  escapeBlock,
  STACK_MAX,
  DESCRIBE_FAILURE_STACK_MAX,
} = await import('../src/lib/redact.ts');

/** 截断标记（与实现同源） */
const TRUNC_MARK = '…[truncated]';

afterAll(() => {
  try {
    rmSync(DATA_DIR_344, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe('describeFailureStack · #344', () => {
  // ① 密钥出现在 message 与各 stack frame ⇒ 全部被红
  test('① message 与各 stack frame 中的密钥均被红', () => {
    const secret = 'frameSecretXYZ';
    const err = new Error(`top ${secret}`);
    err.stack = [
      `Error: top ${secret}`,
      `    at frameA (/app/a.ts:1:1) ${secret}`,
      `    at frameB (/app/b.ts:2:2) leak=${secret}`,
      `    at frameC (/app/c.ts:3:3)`,
    ].join('\n');
    const out = describeFailureStack(err, [secret]);
    expect(out).not.toContain(secret);
    expect(out.split('[redacted]').length - 1).toBeGreaterThanOrEqual(3);
    expect(out).toContain('\n');
  });

  // ② 巨大 stack ⇒ 有界（最终输出 ≤ STACK_MAX；标记计入切片前，可能被吃掉）
  test('② 巨大 stack 有界 ≤ DESCRIBE_FAILURE_STACK_MAX', () => {
    const err = new Error('huge');
    err.stack = 'Error: huge\n' + 'x'.repeat(STACK_MAX + 50_000);
    const out = describeFailureStack(err, []);
    expect(DESCRIBE_FAILURE_STACK_MAX).toBe(STACK_MAX);
    expect(DESCRIBE_FAILURE_STACK_MAX).toBe(8192);
    expect(out.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
    expect(STACK_MAX).toBe(8192);
  });

  // ②b R1：转义膨胀输入下上界仍成立
  test('②b R1：C0 转义膨胀（\\x01×8192）⇒ 输出 ≤ STACK_MAX', () => {
    const err = new Error('esc');
    err.stack = '\x01'.repeat(STACK_MAX);
    const out = describeFailureStack(err, []);
    expect(out.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
    // 半转义不得残留
    expect(out).not.toMatch(/\\u[0-9a-fA-F]{0,3}$/);
  });

  // ②c R1：脱敏膨胀输入下上界仍成立
  test('②c R1：单字符密钥脱敏膨胀（z×8192）⇒ 输出 ≤ STACK_MAX', () => {
    const err = new Error('red');
    err.stack = 'z'.repeat(STACK_MAX);
    const out = describeFailureStack(err, ['z']);
    expect(out.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
    expect(out).not.toContain('z'); // 密钥已红；标记/替代串不含 z
    expect(out).toContain('[redacted]');
  });

  // ②d R2：转义会「生成」密钥字面形态 ⇒ 第二遍脱敏必须吞掉
  test('②d R2：口令字面 \\u0001 + 源含真实 \\x01 ⇒ 输出不得含口令', () => {
    const secret = '\\u0001'; // 6 码元：反斜杠 u 0 0 0 1
    const err = new Error('esc-gen');
    err.stack = 'boom ' + '\u0001' + ' tail';
    const out = describeFailureStack(err, [secret]);
    expect(out).not.toContain(secret);
    expect(out.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
  });

  // ②e R2：截断后尾部不得以密钥真前缀结尾（加固；源文本中该前缀本就可见）
  test('②e R2：Codex 边界例截断后尾部不得以 secr 结尾', () => {
    // 诚实边界：secr 在源文本中本就可见（前缀被 X 证伪后按设计字面吐出）；
    // 本项只钉「截断后的输出尾部」不得再以 secr 结尾。
    const err = new Error('bound');
    err.stack = '\x01'.repeat(1364) + 'aaaa' + 'secrX';
    const out = describeFailureStack(err, ['secret']);
    expect(out.endsWith('secr')).toBe(false);
    expect(out.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
  });

  // ②f R3：截断标记本身可能就是口令 ⇒ 标记须在第二遍脱敏之前并入
  test('②f R3：口令＝标记原文 + 触发截断 ⇒ 输出不得含该口令', () => {
    const secret = TRUNC_MARK; // '…[truncated]'
    const err = new Error('mark-as-secret');
    err.stack = 'x'.repeat(STACK_MAX + 100);
    const out = describeFailureStack(err, [secret]);
    expect(out).not.toContain(secret);
    expect(out.length).toBeLessThanOrEqual(STACK_MAX);
  });

  // ②g R3：无 stack 回退也须走统一流水线（第二遍脱敏）
  test('②g R3：口令 \\u0001 + 无 stack 回退（空/缺/抛）⇒ 输出不得含口令', () => {
    const secret = '\\u0001';
    const msg = 'boom ' + '\u0001' + ' tail';

    // 空 stack
    const empty = new Error(msg);
    empty.stack = '';
    const outEmpty = describeFailureStack(empty, [secret]);
    expect(outEmpty).not.toContain(secret);
    expect(outEmpty.length).toBeLessThanOrEqual(STACK_MAX);

    // 缺失 stack（非 Error）
    const outMissing = describeFailureStack({ message: msg } as unknown as Error, [secret]);
    // 非 Error 走 non-error 哨兵，不带 message；另测 Error 无 stack 属性
    const noStack = new Error(msg);
    Object.defineProperty(noStack, 'stack', { value: undefined, configurable: true });
    const outNoStack = describeFailureStack(noStack, [secret]);
    expect(outNoStack).not.toContain(secret);

    // getter 抛
    const boom = new Error(msg);
    Object.defineProperty(boom, 'stack', {
      get() {
        throw new Error('stack boom');
      },
      configurable: true,
    });
    const outThrow = describeFailureStack(boom, [secret]);
    expect(outThrow).not.toContain(secret);
    expect(outThrow.length).toBeLessThanOrEqual(STACK_MAX);

    // 三个路径均不得含口令
    expect(outEmpty).not.toContain(secret);
    expect(outNoStack).not.toContain(secret);
    expect(outThrow).not.toContain(secret);
    void outMissing;
  });

  // ②h R3：不变量——|out|≤STACK_MAX、无完整密钥、尾部非真前缀
  test('②h R3：不变量断言（上界 / 无完整密钥 / 尾非真前缀）', () => {
    const secrets = ['secret', TRUNC_MARK, '\\u0001'];
    const cases: Array<{ stack?: string; msg?: string; clearStack?: 'empty' | 'throw' }> = [
      { stack: 'aaaa secrX' },
      { stack: '\x01'.repeat(1364) + 'aaaa' + 'secrX' },
      { stack: '\x01'.repeat(STACK_MAX) },
      { stack: 'z'.repeat(STACK_MAX) },
      { stack: 'boom ' + '\u0001' + ' tail' },
      { stack: 'x'.repeat(STACK_MAX + 50) },
      { msg: 'boom ' + '\u0001' + ' tail', clearStack: 'empty' },
      { msg: 'boom ' + '\u0001' + ' tail', clearStack: 'throw' },
    ];
    for (const c of cases) {
      const err = new Error(c.msg ?? 'inv');
      if (c.clearStack === 'empty') err.stack = '';
      else if (c.clearStack === 'throw') {
        Object.defineProperty(err, 'stack', {
          get() {
            throw new Error('no');
          },
          configurable: true,
        });
      } else if (c.stack !== undefined) err.stack = c.stack;

      const out = describeFailureStack(err, secrets);
      expect(out.length).toBeLessThanOrEqual(STACK_MAX);
      for (const s of secrets) {
        if (s.length > 0) expect(out).not.toContain(s);
      }
      // 尾部不得为任一密钥真前缀
      for (const s of secrets) {
        if (s.length < 2) continue;
        for (let len = 1; len < s.length; len++) {
          expect(out.endsWith(s.slice(0, len))).toBe(false);
        }
      }
    }
  });

  // ③ 截断边界处半截密钥不泄（J4）
  test('③ 截断点恰落在密钥真前缀 ⇒ 输出不含该前缀', () => {
    const secret = 'secret1234567890';
    // 构造：前缀填满 STACK_MAX - 前缀长，使截断恰停在密钥真前缀「secret」
    const prefix = 's'.repeat(STACK_MAX - 6); // 6 = 'secret'.length（真前缀）
    const err = new Error('bound');
    err.stack = prefix + secret; // 总长 > STACK_MAX；有界后尾 = 'secret'
    expect(err.stack.slice(0, STACK_MAX).endsWith('secret')).toBe(true);
    const out = describeFailureStack(err, [secret]);
    expect(out).not.toContain('secret');
    expect(out).not.toContain(secret.slice(0, 6));
    expect(out.length).toBeLessThanOrEqual(STACK_MAX);
    // 标记计入切片前；最终 |out|≤STACK_MAX 时标记常被吃掉，不要求保留
  });

  // ④ 病态：会抛的 stack getter / revoked Proxy ⇒ 永不抛并给哨兵
  test('④ 会抛的 stack getter / revoked Proxy ⇒ 永不抛 + 哨兵', () => {
    const boom = new Error('ok-message');
    Object.defineProperty(boom, 'stack', {
      get() {
        throw new Error('stack accessor boom');
      },
      configurable: true,
    });
    expect(() => describeFailureStack(boom, [])).not.toThrow();
    // stack 不可读 ⇒ 退化为 describeFailure（message 可用）
    expect(describeFailureStack(boom, [])).toBe('ok-message');

    const target = { message: 'x' };
    const proxy = new Proxy(target, {
      get() {
        throw new Error('revoked');
      },
      getPrototypeOf() {
        throw new Error('revoked-proto');
      },
    });
    expect(() => describeFailureStack(proxy, [])).not.toThrow();
    const out = describeFailureStack(proxy, []);
    expect(out === '[unreadable]' || out.startsWith('[non-error:')).toBe(true);
  });

  // ⑤ 多行保留：\n 不被转义；\r/\t 保留字面
  test('⑤ 多行保留：\\n/\\r/\\t 字面不被转义', () => {
    const err = new Error('m');
    err.stack = 'Error: m\n\tat a\r\n\tat b\tindent';
    const out = describeFailureStack(err, []);
    expect(out).toContain('\n');
    expect(out).toContain('\r');
    expect(out).toContain('\t');
    expect(out).not.toContain('\\n');
    expect(out).not.toContain('\\r');
    expect(out).not.toContain('\\t');
  });

  // ⑥ 非换行控制符 / DEL+C1 / LS·PS / bidi 照转义
  test('⑥ 非换行控制符 / DEL+C1 / U+2028·2029 / bidi 照转义', () => {
    const err = new Error('ctl');
    err.stack =
      'Error: ctl\n' + `pre\u0001mid\u007f\u009b\u2028\u2029\u202e\u2066post`;
    const out = describeFailureStack(err, []);
    expect(out).toContain('\\u0001');
    expect(out).toContain('\\u007f');
    expect(out).toContain('\\u009b');
    expect(out).toContain('\\u2028');
    expect(out).toContain('\\u2029');
    expect(out).toContain('\\u202e');
    expect(out).toContain('\\u2066');
    const sample = 'a\u0001b\u202Ec';
    expect(escapeBlock(sample)).toBe(escapeLine(sample).replace(/\\n/g, '\n'));
    expect(escapeBlock('a\nb\tc')).toBe('a\nb\tc');
    expect(escapeLine('a\nb\tc')).toBe('a\\nb\\tc');
  });

  // ⑦ 非 Error 输入 ⇒ 退化为 describeFailure 单行文本
  test('⑦ 非 Error 输入退化为 describeFailure 类型化哨兵', () => {
    expect(describeFailureStack(undefined, [])).toBe(describeFailure(undefined, []));
    expect(describeFailureStack(null, [])).toBe('[non-error:null]');
    expect(describeFailureStack(42, [])).toBe('[non-error:number:42]');
    expect(describeFailureStack('str', [])).toBe('[non-error:string:str]');
    expect(describeFailureStack({}, [])).toBe('[non-error:object]');
    const empty = new Error('only-msg');
    empty.stack = '';
    expect(describeFailureStack(empty, [])).toBe(describeFailure(empty, []));
  });

  // ⑧ 六处调用点：源码必经 describeFailureStack；载荷有界+脱敏+保留换行
  test('⑧ 六处调用点载荷断言（有界 + 已脱敏 + 保留换行）', async () => {
    const srcRoot = join(import.meta.dir, '../src');
    const required = [
      { rel: 'app.ts', prefix: "'[api] unhandled error:'" },
      { rel: 'main.ts', prefix: "'[webhooks] boot reconstruction failed:'" },
      { rel: 'lib/webhook-delivery.ts', prefix: "'[webhooks] maintenance failed:'" },
      { rel: 'lib/webhook-delivery.ts', prefix: "'[webhooks] store corrupt during delivery:'" },
      { rel: 'lib/webhook-delivery.ts', prefix: "'[webhooks] executeJob failed:'" },
      { rel: 'lib/audit.ts', prefix: "'[audit] append failed:'" },
    ];
    const hits: string[] = [];
    for (const r of required) {
      const text = readFileSync(join(srcRoot, r.rel), 'utf8');
      const line = text.split('\n').find((l) => l.includes(r.prefix));
      expect(line).toBeTruthy();
      expect(line!).toMatch(/describeFailureStack\s*\(\s*err\s*\)/);
      expect(line!).not.toMatch(/,\s*err\s*\)\s*;?\s*$/);
      hits.push(`${r.rel}:${r.prefix}`);
    }
    expect(hits).toHaveLength(6);

    const secret = 'callSiteSecret42';
    const err = new Error(`payload ${secret}`);
    err.stack = `Error: payload ${secret}\n    at site (/x.ts:1:1)\n    at next`;
    const payload = describeFailureStack(err, [secret]);
    expect(payload.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
    expect(payload).not.toContain(secret);
    expect(payload).toContain('[redacted]');
    expect(payload).toContain('\n');

    const { config } = await import('../src/lib/config.ts');
    const cfgSecret = config.smtp.pass;
    const { createApp } = await import('../src/app.ts');
    const app = createApp();
    app.get('/__oae344_boom', () => {
      const e = new Error(`unhandled ${cfgSecret}`);
      e.stack = `Error: unhandled ${cfgSecret}\n    at boom (/t.ts:1:1)`;
      throw e;
    });
    const errors: unknown[][] = [];
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    try {
      const res = await app.request('http://localhost/__oae344_boom');
      expect(res.status).toBe(500);
      const hit = errors.find(
        (a) => typeof a[0] === 'string' && String(a[0]).includes('[api] unhandled error:'),
      );
      expect(hit).toBeTruthy();
      const p = String(hit![1] ?? '');
      expect(p).not.toContain(cfgSecret);
      expect(p).toContain('[redacted]');
      expect(p).toContain('\n');
      expect(p.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
    } finally {
      spy.mockRestore();
    }

    const { recordAuditEvent } = await import('../src/lib/audit.ts');
    const boom = Object.assign(new Error('EISDIR: illegal operation on a directory'), {
      code: 'EISDIR',
    });
    boom.stack = `Error: EISDIR: illegal operation on a directory\n    at append (/fs.ts:1:1)\n    at record`;
    const writeSpy = spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw boom;
    });
    const appendSpy = spyOn(fs, 'appendFileSync').mockImplementation(() => {
      throw boom;
    });
    const auditErrors: unknown[][] = [];
    const auditSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      auditErrors.push(args);
    });
    try {
      recordAuditEvent({
        event: 'test.344',
        outcome: 'error',
      });
      const hit = auditErrors.find(
        (a) => typeof a[0] === 'string' && String(a[0]).includes('[audit] append failed:'),
      );
      expect(hit).toBeTruthy();
      const p = String(hit![1] ?? '');
      expect(p).not.toContain('\\n');
      expect(p).toContain('\n');
      expect(p.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
      expect(p).toContain('EISDIR');
    } finally {
      auditSpy.mockRestore();
      writeSpy.mockRestore();
      appendSpy.mockRestore();
    }
  });

  // ⑧b R3：webhook-delivery 672（盘文本+err）与 2191（dead letter）载荷断言
  test('⑧b R3：corrupt-log 盘文本脱敏 + dead-letter 走 describeFailureStack', async () => {
    const src = readFileSync(
      join(import.meta.dir, '../src/lib/webhook-delivery.ts'),
      'utf8',
    );
    // 接线：672 盘文本脱敏 + err 入口；2191 logErr 入口
    expect(src).toMatch(
      /corrupted delivery log line \$\{i \+ 1\} skipped:[\s\S]*?escapeLine\(redactSecrets\(line\.slice\(0, 100\)\)\)[\s\S]*?describeFailureStack\(err\)/,
    );
    expect(src).toMatch(
      /failed to write executeJob dead letter:',\s*\n\s*describeFailureStack\(logErr\)/,
    );

    const { config } = await import('../src/lib/config.ts');
    const secret = config.smtp.pass;
    const {
      readAllDeliveryLogRowsFromDisk,
      resetDeliveryLogIndexForTests,
    } = await import('../src/lib/webhook-delivery.ts');

    // —— 672：盘上行含配置口令 ⇒ 日志第二参不得含口令 ——
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const logPath = join(config.dataDir, 'webhook-deliveries.jsonl');
    writeFileSync(logPath, `not-json leak=${secret} tail\n`, 'utf8');
    resetDeliveryLogIndexForTests();
    const corruptErrors: unknown[][] = [];
    const corruptSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      corruptErrors.push(args);
    });
    try {
      readAllDeliveryLogRowsFromDisk();
      const hit = corruptErrors.find(
        (a) =>
          typeof a[0] === 'string' &&
          String(a[0]).includes('corrupted delivery log line') &&
          String(a[0]).includes('skipped'),
      );
      expect(hit).toBeTruthy();
      const diskPart = String(hit![1] ?? '');
      const errPart = String(hit![2] ?? '');
      expect(diskPart).not.toContain(secret);
      expect(diskPart).toContain('[redacted]');
      expect(diskPart.length).toBeLessThanOrEqual(100 * 6 + 20); // 有界切片 + 转义膨胀余量
      // err 面：有界 + 脱敏入口（SyntaxError stack 多行）
      expect(errPart.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
      expect(errPart).toContain('\n');
      expect(errPart).not.toMatch(/,\s*err\s*$/);
    } finally {
      corruptSpy.mockRestore();
    }

    // —— 2191：源码钉 describeFailureStack(logErr)；载荷与入口同形态 ——
    const boom = new Error(`dead-letter ${secret}`);
    boom.stack = `Error: dead-letter ${secret}\n    at writeSync (/fs.ts:1:1)\n    at append`;
    const deadPayload = describeFailureStack(boom);
    expect(deadPayload).not.toContain(secret);
    expect(deadPayload).toContain('[redacted]');
    expect(deadPayload).toContain('\n');
    expect(deadPayload.length).toBeLessThanOrEqual(DESCRIBE_FAILURE_STACK_MAX);
  });

  // ⑨ 声明精确化：#344 六处已收口；全仓对象面裸用仅 #347 白名单
  test('⑨ I6/J8：#344 六处已收口；对象面残余仅 #347 白名单', () => {
    const srcRoot = join(import.meta.dir, '../src');
    const files: string[] = [];
    function walk(dir: string) {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, name.name);
        if (name.isDirectory()) walk(p);
        else if (name.name.endsWith('.ts')) files.push(p);
      }
    }
    walk(srcRoot);

    const objectBareHits: string[] = [];
    const allowed: string[] = [];
    for (const file of files) {
      const rel = file.slice(srcRoot.length + 1);
      const text = readFileSync(file, 'utf8');
      for (const call of extractConsoleCalls(text)) {
        if (!isObjectFaceBareArgs(call.args)) continue;
        const loc = `${rel}:${lineOf(text, call.index)}`;
        const callSrc = text.slice(call.index, call.index + 220);
        if (isObjectFaceDebtAllowed(callSrc)) allowed.push(loc);
        else objectBareHits.push(loc);
      }
    }
    expect(objectBareHits).toEqual([]);
    expect(OBJECT_FACE_DEBT_ISSUE).toBe('#347');
    expect(allowed.length).toBeGreaterThanOrEqual(OBJECT_FACE_DEBT_NEEDLES.length);
  });
});
