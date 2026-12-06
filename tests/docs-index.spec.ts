import { expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// docs/README.md 是 AGENTS.md 指定的文档导航入口：没进导航的文档等于没人找得到，
// 导航里指向不存在文件的链接等于误导。两项都钉住，避免索引再次漂移。
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8')

it('registers every docs/along document in the navigation index', () => {
  const index = read('docs', 'README.md')
  const missing = readdirSync(join(ROOT, 'docs', 'along'))
    .filter(name => name.endsWith('.md'))
    .filter(name => !index.includes(name))
  expect(missing, `这些文档没有进 docs/README.md：${missing.join('、')}`).toEqual([])
})

it('resolves every relative link in the navigation index', () => {
  const index = read('docs', 'README.md')
  const broken: string[] = []
  for (const match of index.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1]!.split('#')[0]
    if (!target || /^(?:https?:|mailto:)/.test(target)) continue
    if (!existsSync(resolve(ROOT, 'docs', target))) broken.push(target)
  }
  expect(broken, `docs/README.md 里有指向不存在文件的链接：${broken.join('、')}`).toEqual([])
})
