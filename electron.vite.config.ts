import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

/**
 * Исправление docx-preview (встроенный конвертер Word → PDF): раздел с другим форматом листа
 * попадал на предыдущую страницу (разрыв ставился после него, а не перед ним), а разрывы
 * раздела «со следующей страницы» игнорировались. Заменяем метод группировки разделов по листам.
 */
function docxPreviewSectionBreaks(): Plugin {
  const original = `    groupByPageBreaks(sections) {
        let current = [];
        let prev;
        const result = [current];
        for (let s of sections) {
            current.push(s);
            if (this.options.ignoreLastRenderedPageBreak || s.pageBreak || this.isPageBreakSection(prev, s.sectProps))
                result.push(current = []);
            prev = s.sectProps;
        }
        return result.filter(x => x.length > 0);
    }`
  const fixed = `    groupByPageBreaks(sections) {
        let current = [];
        let prev = null;
        const result = [current];
        for (let s of sections) {
            if (prev && current.length) {
                const type = s.sectProps?.type ?? "nextPage";
                const newSection = s.sectProps !== prev.sectProps;
                const startsPage = newSection && (this.isPageBreakSection(prev.sectProps, s.sectProps) || (type != "continuous" && type != "nextColumn"));
                if (this.options.ignoreLastRenderedPageBreak || prev.pageBreak || startsPage)
                    result.push(current = []);
            }
            current.push(s);
            prev = s;
        }
        return result.filter(x => x.length > 0);
    }`
  return {
    name: 'docx-preview-section-breaks',
    transform(code, id) {
      if (!/[\\/]docx-preview[\\/]/.test(id) || !code.includes('groupByPageBreaks(sections) {')) return null
      if (!code.includes(original)) throw new Error('docx-preview: не найден исправляемый метод groupByPageBreaks — проверьте версию библиотеки')
      return code.replace(original, fixed)
    }
  }
}

export default defineConfig({
  main: {
    // pdf-lib встраивается в бандл фонового потока, чтобы тот работал вне asar.
    plugins: [externalizeDepsPlugin({ exclude: ['pdf-lib'] })],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'pdflib-worker': resolve(__dirname, 'src/main/pdflib-worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react(), docxPreviewSectionBreaks()],
    // В режиме разработки зависимости пребандлятся в .vite/deps, и плагин-патч их не видит.
    // docx-preview исключаем из пребандла (он и так ES-модуль) — патч применяется и в `npm run dev`;
    // его CommonJS-зависимость jszip пребандлим явно.
    optimizeDeps: {
      exclude: ['docx-preview'],
      include: ['docx-preview > jszip']
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          // скрытая страница встроенного конвертера Word → PDF
          docx: resolve(__dirname, 'src/renderer/docx.html'),
          // скрытая страница встроенного конвертера PDF → Word
          pdfword: resolve(__dirname, 'src/renderer/pdfword.html')
        }
      }
    }
  }
})
