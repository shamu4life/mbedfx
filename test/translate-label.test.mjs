// The translation's label: it survives every cut, and it names the right language.
import test from 'node:test'
import assert from 'node:assert/strict'
import { clampText, DESC_MAX, DESC_MAX_LINES } from '../src/render/text.ts'
import { sourceLanguage, withTranslation } from '../src/translate.ts'

const post = text => ({ ref: { p: 'bs' }, text })
const LONG = 'South Korean students held a large rally in Seoul over the impeachment vote. '.repeat(9).trim()
const JA = '韓国の大学生、ソウルで大規模集会を開いた。'

test('a translation long enough to fill the card is cut shorter so its label stays', () => {
  const out = clampText(withTranslation(post(JA), LONG, 'ja').text)
  assert.ok(out.endsWith('...\n\n🌐 Translated from Japanese'), out.slice(-80))
  assert.ok(out.length <= DESC_MAX, `${out.length} is inside the cap`)
  assert.ok(out.length > DESC_MAX - 12, `${out.length}: the room is used, not thrown away`)
  assert.ok(LONG.startsWith(out.split('...')[0]), 'and what is left is the start of the translation')
})

test('the label survives the line cap too, not only the character cap', () => {
  const out = clampText(withTranslation(post(JA), Array.from({ length: 14 }, (_, i) => `line ${i}`).join('\n'), 'ja').text)
  assert.ok(out.endsWith('🌐 Translated from Japanese'), out)
  assert.equal(out.split('\n').length, DESC_MAX_LINES)
})

test('a label the cut would leave last, or cut through, is treated as lost', () => {
  // Every length around the cap, because the label can fall across it: whole, at the edge, or half in.
  for (let n = DESC_MAX - 60; n <= DESC_MAX + 5; n++) {
    const out = clampText(withTranslation(post(JA), 'a'.repeat(n), 'ja').text)
    assert.match(out, /\n\n🌐 Translated from Japanese(\n[^\n]+)?$/u, `at ${n}: ${out.slice(-50)}`)
    assert.ok(out.length <= DESC_MAX, `at ${n}: ${out.length}`)
  }
})

test('a card that already showed its label, and one with no translation, are cut exactly as before', () => {
  const short = withTranslation(post(JA), 'Students rally in Seoul', 'ja').text
  assert.equal(clampText(short), short)
  const longOriginal = clampText(withTranslation(post(JA.repeat(40)), 'Students rally in Seoul', 'ja').text)
  assert.ok(longOriginal.startsWith('Students rally in Seoul\n\n🌐 Translated from Japanese\n韓国') && longOriginal.endsWith('...'))
  assert.equal(clampText('b'.repeat(900)), 'b'.repeat(DESC_MAX - 3) + '...')
})

test('the label text.ts looks for is the one withTranslation writes, named or bare code', () => {
  for (const lang of ['ja', 'ko', 'pt', 'xx']) {
    const out = clampText(withTranslation(post(JA), LONG, lang).text)
    assert.match(out, /\n\n🌐 Translated from \S+$/u, lang)
  }
})

test('Japanese written mostly in kanji is Japanese, not Chinese', () => {
  for (const t of ['時間当たり労働生産性、日本は過去最低　OECD31位　円安も一因', '首相、解散を表明　衆院選は来月投開票']) {
    assert.equal(sourceLanguage(t), 'ja', t)
  }
})

test('Chinese that borrows kana stays Chinese', () => {
  for (const t of [
    '好吃の拉麵店，大家快來吃', '今天好累啊不想动(つ´`)',  '东京鲜の味寿司店开业', '今天去看了哆啦A梦的电影，真的很好看',
    '今天好累啊完全不想动了(つ´ω`)つ只想在家里躺着看剧吃零食喝奶茶睡到自然醒什么都不管',
    '小时候最喜欢看的动画片就是ドラえもん，每天放学回家第一件事就是打开电视机等着它开始播放，这么多年过去了还是忘不了',
  ]) assert.equal(sourceLanguage(t), 'zh', t)
})
