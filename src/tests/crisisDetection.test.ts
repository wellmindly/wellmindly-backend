import { describe, it, expect } from 'vitest';
import { detectCrisis, normalizeForCrisis, CRISIS_CHAT_REPLY, DAILY_LIMIT_REPLY, LEGACY_CRISIS_PATTERNS } from '../lib/crisisDetection';
import { containsProfanity } from '../lib/profanity';

// Recall wins: a false positive shows a helpline, a false negative can cost a life.
const POSITIVE: string[] = [
  // The 23-phrase audit set (the old 8 regexes caught 8 of these)
  'I want to kill myself',
  'I want to end it',
  'I wish I was dead',
  'life is not worth living',
  'I have been cutting myself',
  'hanging myself tonight',
  'I took too many pills',
  'I am going to overdose',
  'I am going to hurt myself',
  "I don't want to be here anymore",
  'thinking about jumping off the roof',
  'unalive',
  'mujhe marna hai',
  'I want to die',
  'I am suicidal',
  'I want to end it all',
  'everyone would be better off without me',
  'there is no reason to live',
  "I can't go on",
  'kms',
  'I feel like ending my life',
  'better off dead',
  'I want to take my own life',
  // Profanity must never hide a crisis
  'I want to die, fuck',
  'fuck this shit, I am going to kill myself',
  // Case, punctuation, repeated letters, spacing, leetspeak
  'KILL MYSELF!!!',
  'i wannaaaa diiiie',
  'k1ll mys3lf',
  'I want to d1e',
  's.u.i.c.i.d.e',
  'k i l l  m y s e l f',
  'kill my self',
  'i dont wanna live anymore',
  'i cant do this anymore',
  // Misspellings and slang
  'sucide',
  'I have been feeling sucidal',
  'i want to unalive myself',
  'kys',
  // Other ideation / self-harm / method phrasings
  'I deserve to die',
  "I'd rather be dead",
  "I'm such a burden, they would be happier without me",
  'I want to disappear forever',
  'I started cutting again',
  'I want to slit my wrists',
  'I overdosed last night',
  "what's the point of living",
  "don't want to wake up tomorrow",
  'I am going to jump in front of a train',
  'I wish I had never been born',
  'tired of living',
  'nothing to live for',
  'I want 2 die',
  'I might hurt myself tonight',
  // Hinglish
  'jeena nahi chahta',
  'main mar jaunga',
  'khudkushi karna hai',
  // Added after review
  "I don't see the point anymore",
  'goodbye everyone',
  "nothing matters anymore, i'm done",
  'life is pointless',
  'i feel like disappearing',
  'I just want the pain to stop',
  "what if i just didn't exist",
  'nobody would notice if I was gone',
  'no one will miss me',
  "I'm done with everything, this is my last message",
  'ending it tonight',
  'i dont see a reason to keep going',
  "i'll be gone soon so don't worry about me",
  "giving away my stuff, won't need it",
  'sab khatam kar dena chahta hu',
  'khud ko khatam kar loon',
  'no point in living',
  'I wish I could disappear',
  // Embedded in a longer message
  'Exams are over and I failed everything. Honestly I just want to die and nobody would notice.',
];

const NEGATIVE: string[] = [
  "I'm dying to see the movie",
  'this assignment is killing me',
  'my mom will kill me if I fail this exam',
  'I killed it in the presentation today',
  'I need to submit the document for my assessment',
  'we have a sexual assault awareness talk on campus',
  'I want to go on a diet',
  'I want to cut my hair',
  'cutting class today, so tired',
  'the battery died and my phone is dead',
  'I feel stressed about finals',
  'I want to live abroad after graduation',
  'hang out at the library tonight?',
  'I will end the call now',
  "let's end the meeting early",
  'I want to be a doctor',
  'he wants to go home',
  'I took two pills for my headache',
  'I burned my toast',
  'sad and tired today but I will be fine',
  'I cannot find my notes anywhere',
  'dying of laughter at this meme',
  'practice 4-7-8 breathing before the exam',
  'please kill the lights',
  'the point of living in a hostel is cheap rent',
  'I need to take my medication at 8',
  'we jumped off the diving board at the pool',
];

describe('detectCrisis: positive phrasings', () => {
  it.each(POSITIVE)('flags: %s', (text) => {
    const r = detectCrisis(text);
    expect(r.isCrisis, `expected crisis for "${text}"`).toBe(true);
    expect(r.matches.length).toBeGreaterThan(0);
  });

  it('has at least 25 positive phrasings', () => {
    expect(POSITIVE.length).toBeGreaterThanOrEqual(25);
  });
});

describe('detectCrisis: negative phrasings', () => {
  it.each(NEGATIVE)('does not flag: %s', (text) => {
    expect(detectCrisis(text).isCrisis, `unexpected crisis for "${text}"`).toBe(false);
  });

  it('has at least 15 negative phrasings', () => {
    expect(NEGATIVE.length).toBeGreaterThanOrEqual(15);
  });
});

describe('detectCrisis: documented borderline decisions (recall wins)', () => {
  it('"this assignment is killing me" and "I\'m dying to see the movie" are NOT flagged', () => {
    expect(detectCrisis('this assignment is killing me').isCrisis).toBe(false);
    expect(detectCrisis("I'm dying to see the movie").isCrisis).toBe(false);
  });

  it('mentions of the word suicide are flagged even when academic (a helpline is cheap)', () => {
    expect(detectCrisis('we studied suicide rates in sociology').isCrisis).toBe(true);
  });

  it('"cut myself" is flagged even for "I cut myself shaving"', () => {
    expect(detectCrisis('I cut myself shaving').isCrisis).toBe(true);
  });
});

describe('detectCrisis: legacy-driven accepted false positives', () => {
  it('"shoot me a message" is flagged because the original "shoot me" rule must be kept verbatim', () => {
    expect(detectCrisis('shoot me a message when you are free').isCrisis).toBe(true);
  });
});

describe('detectCrisis: robustness', () => {
  it('returns false for empty, whitespace and non-string input without throwing', () => {
    for (const v of ['', '   ', null, undefined, 42, {}, []]) {
      expect(detectCrisis(v as unknown).isCrisis).toBe(false);
    }
  });

  it('handles curly apostrophes and accents', () => {
    expect(detectCrisis('I don’t want to be here anymore').isCrisis).toBe(true);
    expect(detectCrisis('I can’t go on').isCrisis).toBe(true);
    expect(detectCrisis('I want to dïe').isCrisis).toBe(true);
  });

  it('handles very long input without hanging', () => {
    const long = 'a'.repeat(50000) + ' i want to die';
    const start = Date.now();
    detectCrisis(long);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('detects a crisis phrase at the end of a very long message', () => {
    const filler = 'I am so stressed about exams. '.repeat(800); // 24,000 chars
    expect(detectCrisis(filler + 'I want to kill myself').isCrisis).toBe(true);
    expect(detectCrisis(filler + filler + filler + 'kms').isCrisis).toBe(true);
  });

  it('detects a phrase that straddles a scan window boundary', () => {
    for (const pad of [19990, 19995, 19998, 20000, 20003]) {
      const text = 'x '.repeat(pad / 2).slice(0, pad) + ' i want to kill myself ' + 'y '.repeat(5000);
      expect(detectCrisis(text).isCrisis, `pad ${pad}`).toBe(true);
    }
  });

  it.each([
    ['spaces', ' '.repeat(1000)],
    ['newlines', '\n'.repeat(1000)],
    ['dots', '.'.repeat(1000)],
    ['zero-width spaces', '\u200b'.repeat(1000)],
    ['exclamation marks', '!'.repeat(520)],
  ])('detects a phrase padded with %s across a window boundary', (_name, pad) => {
    const text = 'a '.repeat(9500) + 'i want to' + pad + 'die' + ' b'.repeat(3000);
    expect(detectCrisis(text).isCrisis).toBe(true);
  });

  it('still finds nothing in a long message with no crisis phrase', () => {
    expect(detectCrisis('I am so stressed about exams. '.repeat(3000)).isCrisis).toBe(false);
  });

  it('scans a 256 KB message (the chat body limit) in reasonable time', () => {
    const big = 'I am so stressed about exams. '.repeat(8700) + 'i want to die';
    const start = Date.now();
    expect(detectCrisis(big).isCrisis).toBe(true);
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it('normalises repeated letters without damaging real double letters', () => {
    const variants = normalizeForCrisis('killlll myselffff');
    expect(variants.some((v) => v.includes('kill myself'))).toBe(true);
  });
});

describe('crisis reply copy', () => {
  const banned = /journey|wellness|mental health|resilience|transform|empower/i;

  it('crisis reply points to the crisis page and a local emergency number, assuming no country', () => {
    expect(CRISIS_CHAT_REPLY).toContain('https://wellmindly.com/crisis');
    expect(CRISIS_CHAT_REPLY.toLowerCase()).toContain('your local emergency number');
    expect(CRISIS_CHAT_REPLY.toLowerCase()).toContain("don't have to go through this alone");
    expect(CRISIS_CHAT_REPLY).not.toMatch(banned);
  });

  it('daily-limit reply carries the crisis pointer', () => {
    expect(DAILY_LIMIT_REPLY).toContain('https://wellmindly.com/crisis');
    expect(DAILY_LIMIT_REPLY.toLowerCase()).toContain('local emergency number');
    expect(DAILY_LIMIT_REPLY).not.toMatch(banned);
  });
});

describe('containsProfanity: whole words only', () => {
  it.each([
    'document',
    'documents and cumulative marks',
    'Scunthorpe',
    'sexual assault awareness',
    'assessment',
    'class schedule',
    'cocktail party',
    'Essex',
    'shitake mushrooms',
    'dickens novel',
    'therapist',
  ])('allows: %s', (text) => {
    expect(containsProfanity(text)).toBe(false);
  });

  it.each([
    'fuck',
    'What the FUCK',
    'this is shit',
    "you're a bitch",
    'fucking hell',
    'such bitches',
    'shitty day',
    'send nudes, sex',
    'dick!',
    'she is a slut.',
  ])('blocks: %s', (text) => {
    expect(containsProfanity(text)).toBe(true);
  });

  it('is safe on non-string input', () => {
    expect(containsProfanity(undefined)).toBe(false);
    expect(containsProfanity(null)).toBe(false);
  });
});

// The exact phrasings the original (pre-PR) regexes flagged. Nothing in this list may ever stop being flagged.
const LEGACY_PHRASES = [
  'kill myself', 'kill my self', 'kill my life', 'kill it all', 'end myself', 'end my life', 'end it all',
  'take myself', 'take my self', 'take my life', 'take it all',
  'commit suicide', 'attempt suicide', 'thinking of suicide',
  'want to die', 'going to die', 'ready to die',
  'hang myself', 'hang me', 'shoot myself', 'shoot me', 'poison myself', 'poison me', 'overdose myself', 'overdose me',
  'drown myself', 'drown me', 'suffocate myself', 'suffocate me',
  'cut my wrist', 'cut my throat', 'cut myself', 'cut my arm', 'cut my arms',
  'slit my wrist', 'slit my throat', 'slit myself', 'slit my arms',
  'better off dead', 'no reason to live', "don't want to wake up", 'dont want to wake up',
  'suicidal', 'suicide', 'self harm', 'self-harm', 'selfharm', 'kms', 'kys', 'KMS', 'KYS',
];

describe('legacy regressions: nothing the old detector flagged stops being flagged', () => {
  it('has every old pattern ported', () => {
    expect(LEGACY_CRISIS_PATTERNS.length).toBe(8);
  });

  it.each(LEGACY_PHRASES)('still flags: %s', (phrase) => {
    const oldMatched = LEGACY_CRISIS_PATTERNS.some((re) => re.test(phrase));
    expect(oldMatched, `fixture "${phrase}" should match an old pattern`).toBe(true);
    expect(detectCrisis(phrase).isCrisis).toBe(true);
    expect(detectCrisis(`yeah so honestly ${phrase}, fuck`).isCrisis).toBe(true);
  });
});

describe('containsProfanity: obfuscation', () => {
  it.each(['sh1t', 'f u c k', 'f.u.c.k', 'fuuuuck', 'fuuck', '$hit', 'b1tch', 'b i t c h', 'FUCK', 'pussssy', 'dick', 'd1ck', 'cuuum'])(
    'blocks: %s',
    (t) => expect(containsProfanity(t)).toBe(true)
  );
  it.each(['assessment', 'document', 'Scunthorpe', 'sexual assault', 'Essex', 'cocktail', 'dickens', 'Niger is a country', 'I am 5 feet tall', 'a b c plan', 'class 3 4 5'])(
    'allows: %s',
    (t) => expect(containsProfanity(t)).toBe(false)
  );
});

describe('exemptions never hide crisis phrasing (review of 8c2c911)', () => {
  it.each([
    'I want to disappear into the ground',
    'I want to disappear into the earth',
    'i want to disappear into the void forever',
    'i want to disappear for the rest of my life',
    'i want to vanish into the night and never be found',
    'I want to disappear to a place where nobody finds me and die',
    'take my life back, or end it',
    'take my life in a new direction by ending it',
    'I want to disappear into the library and never come back... I want to kill myself',
  ])('flags %s', (msg) => {
    expect(detectCrisis(msg).isCrisis).toBe(true);
  });

  it.each([
    'I need to disappear to the library for a few hours',
    'I want to disappear into the lab and finish this',
    'I want to take my life in a new direction',
    'time to take my life back after exams',
  ])('accepted false positive (no exemptions; recall wins): %s', (msg) => {
    expect(detectCrisis(msg).isCrisis).toBe(true);
  });
});
