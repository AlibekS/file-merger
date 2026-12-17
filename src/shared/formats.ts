// Расширения файлов, с которыми работают инструменты.

import type { FileKind } from './types'

/** Документы Word и совместимые форматы (открываются Microsoft Word и LibreOffice). */
export const WORD_EXTENSIONS = ['docx', 'doc', 'docm', 'dotx', 'dotm', 'dot', 'rtf', 'odt']

/** Форматы на основе Office Open XML: их понимает и встроенный конвертер. */
export const OOXML_EXTENSIONS = ['docx', 'docm', 'dotx', 'dotm']

export const EXTENSIONS: Record<FileKind, string[]> = {
  pdf: ['pdf'],
  word: WORD_EXTENSIONS
}

/** Расширение без точки в нижнем регистре. */
export function extOf(path: string): string {
  const m = /\.([^./\\]+)$/.exec(path)
  return m ? m[1].toLowerCase() : ''
}

export function isWordFile(path: string): boolean {
  return WORD_EXTENSIONS.includes(extOf(path))
}
