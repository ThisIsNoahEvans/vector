// A platform-specific app still needs its build host for a generic issue like "Fix login".
export function appPlatform(repo, { description = '', primaryLanguage, root } = {}) {
  const name = repo.split('/').at(-1).replaceAll('_', '-');
  const text = `${name} ${description ?? ''}`;
  const files = root?.entries ?? [];
  const mac = files.some((f) => /\.xc(odeproj|workspace)$/i.test(f.name)) || /\b(ios|ipados|macos|watchos|tvos|visionos|xcode|swiftui)\b/i.test(text)
    || /\b(mac|iphone|ipad) app\b/i.test(text);
  const windows = files.some((f) => /^(Package\.appxmanifest|.*\.wapproj)$/i.test(f.name)) || /\bwindows\b/i.test(name) || /\b(windows (app|desktop|service|client|devices?|installer)|winui|wpf|winforms)\b/i.test(text)
    || (primaryLanguage?.name === 'PowerShell' && /\bwindows\b/i.test(text));
  if ((mac && windows) || /\b(cross-platform|android|linux)\b/i.test(description)) return 'any';
  return mac ? 'macos' : windows ? 'windows' : 'any';
}

export function requiredOs(repo, issue, ai) {
  const app = issue.appOs ?? appPlatform(repo);
  if (app !== 'any') return app;
  const labels = issue.labels ?? [];
  const target = issue.title ?? '';
  const mac = labels.some((l) => /^(ios|macos|ipados|xcode)$/i.test(l))
    || /\b(ios apps?|macos apps?|xcode|swiftui|uikit|appkit|xcodebuild)\b/i.test(target);
  const windows = labels.some((l) => /^windows$/i.test(l))
    || /\b(windows (apps?|service|installer|client)|winui|winforms|wpf)\b/i.test(target);
  if (mac !== windows) return mac ? 'macos' : 'windows';
  return ai?.needs_os ?? 'any';
}

export function platformProblem(os, required) {
  if (required !== 'any' && os !== required) return `requires ${required === 'macos' ? 'macOS' : required === 'windows' ? 'Windows' : required}`;
}
