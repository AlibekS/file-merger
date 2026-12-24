// Возможности ОС, которые нужно знать и main-процессу, и интерфейсу до первой отрисовки.

/** Системный материал окна: vibrancy в macOS, Acrylic в Windows 11 22H2+. release — os.release(). */
export function hasNativeGlass(platform: string, release: string): boolean {
  if (platform === 'darwin') return true
  if (platform === 'win32') return Number(release.split('.')[2] ?? 0) >= 22621
  return false
}
