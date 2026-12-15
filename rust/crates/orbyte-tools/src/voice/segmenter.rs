//! The utterance logic of `voice-worker.ts`, independent of the recognizer: Parakeet is an offline model, so speech is
//! cut into utterances by a simple energy gate; the open utterance is re-decoded about every 0.8 s of new speech
//! (partial) and decoded once more when a pause ends it (final).

pub const RATE: usize = 16000;
const PREROLL: usize = RATE * 3 / 10; // audio kept from just before speech starts
const PAUSE: usize = RATE * 7 / 10; // silence that ends an utterance
const REDECODE: usize = RATE * 8 / 10; // new speech between partial decodes
const MAX_SEG: usize = RATE * 25; // an utterance is cut here so one decode stays bounded
const MIN_FINAL: usize = RATE / 5;

pub struct Segmenter {
    pre: std::collections::VecDeque<Vec<f32>>,
    pre_len: usize,
    seg: Vec<Vec<f32>>,
    seg_len: usize,
    speaking: bool,
    silence: usize,
    since_decode: usize,
    last: String,
    noise: f32,
}

impl Default for Segmenter {
    fn default() -> Self {
        Self { pre: Default::default(), pre_len: 0, seg: vec![], seg_len: 0, speaking: false, silence: 0, since_decode: 0, last: String::new(), noise: 0.003 }
    }
}

fn join(parts: &[Vec<f32>], len: usize) -> Vec<f32> {
    let mut all = Vec::with_capacity(len);
    for p in parts {
        all.extend_from_slice(p);
    }
    all
}

impl Segmenter {
    /// Feeds one chunk. `decode` turns samples into text; `post(kind, text)` sends a transcript.
    pub fn feed(&mut self, x: Vec<f32>, decode: &mut dyn FnMut(&[f32]) -> String, post: &mut dyn FnMut(&str, String)) {
        let e: f32 = x.iter().map(|v| v * v).sum();
        let rms = (e / (x.len().max(1) as f32)).sqrt();
        let voiced = rms > (0.012f32).max(self.noise * 3.0);
        if !voiced && !self.speaking {
            self.noise = self.noise * 0.95 + rms * 0.05;
        }
        if voiced && !self.speaking {
            self.speaking = true;
            self.seg = self.pre.drain(..).collect();
            self.seg_len = self.pre_len;
            self.pre_len = 0;
        }
        if !self.speaking {
            self.pre_len += x.len();
            self.pre.push_back(x);
            while self.pre.front().is_some_and(|f| self.pre_len - f.len() >= PREROLL) {
                self.pre_len -= self.pre.pop_front().map(|f| f.len()).unwrap_or(0);
            }
            return;
        }
        let n = x.len();
        self.seg.push(x);
        self.seg_len += n;
        self.silence = if voiced { 0 } else { self.silence + n };
        if voiced {
            self.since_decode += n;
        }
        if self.silence >= PAUSE || self.seg_len >= MAX_SEG {
            return self.finish(decode, post);
        }
        if self.since_decode >= REDECODE {
            self.since_decode = 0;
            let t = decode(&join(&self.seg, self.seg_len)).trim().to_string();
            if !t.is_empty() && t != self.last {
                self.last = t.clone();
                post("partial", t);
            }
        }
    }

    /// Ends the open utterance: decodes it once more (if long enough) as `final`.
    pub fn finish(&mut self, decode: &mut dyn FnMut(&[f32]) -> String, post: &mut dyn FnMut(&str, String)) {
        if self.seg_len >= MIN_FINAL {
            let t = decode(&join(&self.seg, self.seg_len)).trim().to_string();
            if !t.is_empty() {
                post("final", t);
            }
        }
        self.seg.clear();
        self.seg_len = 0;
        self.speaking = false;
        self.silence = 0;
        self.since_decode = 0;
        self.last.clear();
    }

    pub fn speaking(&self) -> bool {
        self.speaking
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(n: usize, amp: f32) -> Vec<f32> {
        (0..n).map(|i| if i % 2 == 0 { amp } else { -amp }).collect()
    }

    #[test]
    fn silence_stays_quiet_and_speech_gives_partials_then_a_final_after_a_pause() {
        let mut s = Segmenter::default();
        let mut decoded_lens = vec![];
        let mut decode = |x: &[f32]| {
            decoded_lens.push(x.len());
            format!("words {}", x.len() / 1600)
        };
        let mut out: Vec<(String, String)> = vec![];
        let mut post = |k: &str, t: String| out.push((k.to_string(), t));
        let chunk = 1600; // 0.1 s
        for _ in 0..10 {
            s.feed(tone(chunk, 0.0005), &mut decode, &mut post);
        }
        assert!(!s.speaking());
        for _ in 0..10 {
            s.feed(tone(chunk, 0.3), &mut decode, &mut post);
        }
        assert!(s.speaking());
        for _ in 0..8 {
            s.feed(tone(chunk, 0.0), &mut decode, &mut post);
        }
        assert!(!s.speaking());
        let kinds: Vec<&str> = out.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(kinds, vec!["partial", "final"]);
        // The utterance includes pre-roll (≥0.3 s before speech) plus the speech and the pause.
        assert!(decoded_lens[0] >= PREROLL + REDECODE);
    }

    #[test]
    fn a_very_short_blip_gives_no_final() {
        let mut s = Segmenter::default();
        let mut out = vec![];
        s.feed(tone(800, 0.3), &mut |_x: &[f32]| "x".to_string(), &mut |k: &str, t: String| out.push((k.to_string(), t)));
        s.finish(&mut |_x: &[f32]| "x".to_string(), &mut |k: &str, t: String| out.push((k.to_string(), t)));
        assert!(out.is_empty());
    }
}
