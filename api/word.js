import { allWords, pickLapsedWord } from '../lib/words.js'

// One word, no side effects. The sender uses the same picker through
// lib/words.js; this route exists so the page can preview what would arrive.
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' })
  const word = pickLapsedWord(allWords(), [])
  if (!word) return res.status(404).json({ error: 'no lapsed words' })
  return res.status(200).json({
    term: word.term,
    meaning: word.meaning,
    example: word.example,
    example_en: word.example_en,
    mnemonic: word.mnemonic,
    island: word.island,
    url: `https://islands-green.vercel.app/w/${encodeURIComponent(word.term)}`,
  })
}
