// Language and mobile extensions (Python, Pylance, Dart, Flutter, React Native Tools, Expo Tools): fixed command lines
// typed into the project's Terminal on a click. The only variable part is the open file's path, which is quoted.
import type { ExtensionId } from '../../shared/extensions';

export interface CommandDef {
  label: string;
  /** Command line; {file} is replaced by the open file's quoted path, {py} by the chosen Python. */
  cmd: string;
  /** Needs an open file with one of these extensions. */
  fileExt?: readonly string[];
}

export const COMMAND_SETS: Partial<Record<ExtensionId, readonly CommandDef[]>> = {
  python: [
    { label: 'Run this file', cmd: '{py} {file}', fileExt: ['py'] },
    { label: 'Check syntax of this file', cmd: '{py} -m py_compile {file}', fileExt: ['py'] },
    { label: 'Create .venv', cmd: '{py} -m venv .venv' },
    { label: 'Install requirements.txt', cmd: '{py} -m pip install -r requirements.txt' },
    { label: 'Python version', cmd: '{py} --version' },
  ],
  pylance: [
    { label: 'Type-check the project (pyright)', cmd: 'pyright' },
    { label: 'Type-check this file', cmd: 'pyright {file}', fileExt: ['py'] },
    { label: 'Install pyright into .venv', cmd: '{py} -m pip install pyright' },
  ],
  dart: [
    { label: 'dart format this file', cmd: 'dart format {file}', fileExt: ['dart'] },
    { label: 'dart analyze', cmd: 'dart analyze' },
    { label: 'Run this file', cmd: 'dart run {file}', fileExt: ['dart'] },
    { label: 'dart pub get', cmd: 'dart pub get' },
  ],
  flutter: [
    { label: 'flutter doctor', cmd: 'flutter doctor' },
    { label: 'flutter devices', cmd: 'flutter devices' },
    { label: 'flutter pub get', cmd: 'flutter pub get' },
    { label: 'flutter run', cmd: 'flutter run' },
    { label: 'flutter build apk', cmd: 'flutter build apk' },
    { label: 'flutter build web', cmd: 'flutter build web' },
  ],
  reactNative: [
    { label: 'Start Metro', cmd: 'npx react-native start' },
    { label: 'Run on Android', cmd: 'npx react-native run-android' },
    { label: 'Run on iOS', cmd: 'npx react-native run-ios' },
    { label: 'Doctor', cmd: 'npx react-native doctor' },
  ],
  expo: [
    { label: 'expo start', cmd: 'npx expo start' },
    { label: 'Open on Android', cmd: 'npx expo start --android' },
    { label: 'Open on iOS', cmd: 'npx expo start --ios' },
    { label: 'Open in web', cmd: 'npx expo start --web' },
    { label: 'expo prebuild', cmd: 'npx expo prebuild' },
    { label: 'expo doctor', cmd: 'npx expo-doctor' },
  ],
};

/** PowerShell/sh-safe single-quoted path. Pure. */
export const quotePath = (p: string): string => `'${p.replace(/'/g, "''")}'`;

/** The command line for `def`, or null when it needs an open file of another type. Pure. */
export function buildCommand(def: CommandDef, file: string | null, python: string): string | null {
  if (def.cmd.includes('{file}')) {
    const ext = file?.split('.').pop()?.toLowerCase() ?? '';
    if (!file || (def.fileExt && !def.fileExt.includes(ext))) return null;
  }
  const py = /^[\w.\\/: -]+$/.test(python) ? (/\s/.test(python) ? `& ${quotePath(python)}` : python) : 'python';
  return def.cmd.replace('{file}', file ? quotePath(file) : '').replace(/\{py\}/g, py);
}
