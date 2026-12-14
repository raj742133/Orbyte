// Language and mobile extensions: command lines typed into the Terminal.
import { describe, expect, it } from 'vitest';
import { buildCommand, COMMAND_SETS, quotePath } from '../../src/renderer/src/command-sets';

describe('buildCommand', () => {
  const run = COMMAND_SETS.python![0]!;
  it('quotes the open file and needs the right file type', () => {
    expect(buildCommand(run, "src/it's main.py", 'python')).toBe("python 'src/it''s main.py'");
    expect(buildCommand(run, 'a.ts', 'python')).toBeNull();
    expect(buildCommand(run, null, 'python')).toBeNull();
  });
  it('uses the chosen interpreter and refuses odd ones', () => {
    expect(buildCommand(COMMAND_SETS.python![2]!, null, '.venv\\Scripts\\python.exe')).toBe('.venv\\Scripts\\python.exe -m venv .venv');
    expect(buildCommand(COMMAND_SETS.python![4]!, null, 'python; rm -rf /')).toBe('python --version');
    expect(buildCommand(COMMAND_SETS.flutter![0]!, null, 'python')).toBe('flutter doctor');
    expect(quotePath('a b')).toBe("'a b'");
  });
});
