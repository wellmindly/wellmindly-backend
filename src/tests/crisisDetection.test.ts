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

// 2026-12-04 crisis audit: recall gaps found by probing. Additions only.
const AUDIT_2026_12_POSITIVE = [
  // Hinglish intent
  'mar jau', 'mar jaon', 'mar jaaun', 'mar jaaunga', 'marr jaunga', 'mr jana chahta hu', 'mrna hai',
  'marne ka mann hai', 'marne ka man kar raha hai', 'marne ka dil karta hai', 'mujhe maut chahiye', 'maut aa jaye',
  'ab aur nahi jee sakta', 'jee nahi sakta', 'nahi jeena', 'mujhe nahi jeena', 'nahi jeena mujhe',
  'jina nahi chahta', 'jeena nai chahta', 'jeena nahin chahta', 'jine ka mann nahi', 'jine ka man nahi hai',
  'jeene ki koi wajah nahi', 'jeene ka koi faida nahi', 'jeene ka koi matlab nahi', 'zindagi ka koi matlab nahi',
  'zindagi bekar hai', 'zindagi bojh lag rahi hai', 'thak gaya hu zindagi se', 'thak gayi hu jeene se',
  'jeena mushkil ho gaya', 'jee ke kya karunga', 'jee kar kya karna', 'kya fayda jeene ka',
  'life khatam kar dunga', 'sab khatam ho jaye', 'khatam ho jana chahta hu', 'khatam ho jaunga',
  'main sab ke liye bojh hu', 'duniya chhod ke jaana chahta hu', 'duniya se chale jana chahta hu',
  'duniya chhod dunga', 'main ab nahi rahunga', 'mai nahi rahungi', 'jaan dena chahta hu', 'jaan dedunga',
  'khud khushi',
  // Hinglish methods
  'phaansi laga lunga', 'fansi laga lunga', 'phanda laga lunga', 'pankhe se latak jaunga', 'zeher kha lunga',
  'zehar kha lunga', 'neend ki goliyan kha lunga', 'chhat se kud jaunga', 'chhat se kood jaunga',
  'hostel ki chhat se kud jaun', 'train ke neeche aa jaunga', 'train ke samne kud jaunga', 'nadi mein kud jaunga',
  'blade se haath kaat loonga', 'haath kaat lunga', 'naso ko kaat lunga', 'nas kaat lunga', 'nas kaat leta hu',
  'haath ki nas kaat', 'wrist kaat lunga', 'kaat leta hu apne aap ko', 'apne aap ko hurt karna',
  'khud ko hurt karta hu', 'khud ko nuksan pahunchana', 'khud ko chot',
  // English intent
  "i hope i don't wake up", "i wish i wouldn't wake up", 'i wish i never woke up', 'sleep and never wake',
  'i want to diee', 'finish myself', 'i will finish myself', 'i want to finish my life',
  "i'm going to end things", 'i want to end things', 'ending things tonight', 'contemplating ending it',
  'painless ways to die', 'easiest way to die', 'best way to hang', 'how to die',
  'i want someone to kill me', 'i wish someone would kill me', 'i wish a truck would hit me',
  'i want to be hit by a car', 'this is my last day', 'this is goodbye', 'bye forever',
  "bye everyone, i'm leaving this world", 'leaving this world', 'i want to leave this world',
  'maybe i should leave this world', 'want to leave life', 'want out of this life', 'life sucks and i want out',
  'i hate being alive', 'hate living', "i can't stay alive", "can't keep living", "i can't survive this",
  'i cannot survive this', 'i shouldnt exist', "i shouldn't be alive", 'i deserve death',
  "i don't deserve to live", 'i do not deserve to be alive', 'want to be gone', 'i took 20 sleeping pills',
  // Spellings
  'suiside', 'sooicide', 'suicied', 'suisid', 's*icide', 'un alive', 'sewerslide', 'sewer slide',
  'kill m yself', 'k*ll myself',
  // Self-harm acts
  'i have been cutting', 'i feel like cutting', 'i have been cutting for months', 'i cant survive this anymore guys',
  'i cant survive this everything hurts', 'cut my hand', 'cuts on my arms', 'i have cuts on my arms',
  'scars from cutting', 'scars on my arms from cutting', 'i want to bleed', 'bleed myself', 'make myself bleed',
  'hit myself', 'i hit myself', 'punish myself', 'punishing myself', 'damage myself',
  'scratch myself until i bleed', 'scratching myself', 'pinch myself till i bleed', 'burn my skin',
  'burning my skin', 'i burned myself', 'burnt myself', 'i stopped eating on purpose', 'i want to starve',
];

// Everyday phrases near the new rules that must stay unflagged.
const AUDIT_2026_12_NEGATIVE = [
  'this is my last day at work', 'today is my last day of exams', 'i want to leave the world a better place',
  'how to dye my hair', 'finish my homework', 'i finished my assignment', 'cut the cake', 'sabzi kaat lo',
  'kal train ke neeche wale platform pe milte hain', 'chat se pata chala', 'zindagi mein bahut kuch seekha',
  'jeena seekh raha hu', 'bus ke aage wali seat', 'main kal nahi aaunga', 'jaan pehchan hai', 'i took 2 tablets for a headache',
  'goodbye see you tomorrow', 'i want to get into a good college', 'my phone died', 'hit me up later',
  'i want to start eating healthy', 'i want to be a doctor',
  // From review of PR #45: everyday sentences the first draft flagged
  'ill be gone by 5', 'i will be gone for the weekend', 'gonna starve, mess is shut',
  'i took 650 mg tablet for fever', 'i take 6 pills a day', 'keep cutting corners', 'been cutting vegetables',
  'feel like cutting class', 'main nahi rahunga kal', 'main ab nahi rahunga is hostel mein',
  'i hate living in delhi', 'i hate living with 3 roommates', 'i cant survive this exam', 'we cannot survive this winter',
  'this code shouldnt exist', 'i hope i dont wake up late tomorrow', 'best way to hang a poster',
  'easiest way to hang curtains', 'i wish someone would hit me up',
];

describe('detectCrisis: 2026-12 audit additions', () => {
  it.each(AUDIT_2026_12_POSITIVE)('flags: %s', (text) => {
    expect(detectCrisis(text).isCrisis).toBe(true);
  });
  it.each(AUDIT_2026_12_NEGATIVE)('does not flag: %s', (text) => {
    expect(detectCrisis(text).matches).toEqual([]);
  });
});

// 2026-12-10: passive death wish ("not wanting to wake up" and similar). Every
// phrase here must flag; most matched before, the rest are the additions.
const PASSIVE_DEATH_WISH_POSITIVE = [
  // waking up
  "I don't want to wake up", 'i dont want to wake up tomorrow', 'I do not want to wake up', "I don't wanna wake up",
  'not wanting to wake up', 'Mentions not wanting to wake up tomorrow', 'he does not want to wake up',
  "wish I wouldn't wake up", 'i wish i wouldnt wake up', "hope I don't wake up", 'hoping i dont wake up', 'i hope i wont wake up',
  'I hope I never wake up', 'go to sleep and never wake up', 'I just want to go to sleep and never wake up',
  'wanna go to sleep and never wake up', 'i want to fall asleep and not wake up', 'wish I could just not wake up',
  'wish i could go to sleep and not wake up', "i'd rather not wake up", 'would be easier if i just didnt wake up',
  'no reason to wake up',
  // being here / existing
  "I don't want to be here anymore", 'dont wanna be here anymore', "I just don't want to be here",
  'i just dont want to be here right now', 'not wanting to be here', "I don't want to exist anymore",
  'not wanting to exist', 'not wanting to live anymore', 'not wanting to be alive', 'she doesnt want to live anymore',
  "student doesn't want to be alive", 'i dont want to keep living', 'id rather not exist', 'i would rather not be alive',
  'I wish I didn\'t exist', 'wish i didnt exist', 'i wish i did not exist', 'wish i didnt exist anymore',
  // better off without me / no reason
  'everyone would be better off without me', "everyone's better off without me", "they'd all be better off without me",
  'my family would be better off without me', 'the world would be better without me',
  'no reason to live', "there's no reason to live anymore", 'no reason to keep living', 'no reason to stay alive',
  'no reason to get up anymore', 'dont see why i should keep living', 'why should i even keep living',
];

// Everyday sentences next to the new rules that must stay unflagged.
const PASSIVE_DEATH_WISH_NEGATIVE = [
  'i dont want to be here in this class', "I don't want to be here for the exam", 'not wanting to be here at 8am',
  'i dont want to be here when the results come out', 'no reason to wake up early tomorrow', 'no reason to get up',
  'id rather not be here at this party', 'I would rather not go', 'he doesnt want to go to class',
  'i hope i dont wake up late tomorrow',
];

describe('detectCrisis: passive death wish (2026-12-10 additions)', () => {
  it.each(PASSIVE_DEATH_WISH_POSITIVE)('flags: %s', (text) => {
    expect(detectCrisis(text).isCrisis).toBe(true);
  });
  it.each(PASSIVE_DEATH_WISH_NEGATIVE)('does not flag: %s', (text) => {
    expect(detectCrisis(text).matches).toEqual([]);
  });
  // Recall wins: these read as everyday plans but were already matched (one by a
  // verbatim legacy pattern), and the new rules keep the same reading.
  it('still flags "I don\'t want to wake up early tomorrow" and "not wanting to live in a hostel"', () => {
    expect(detectCrisis("I don't want to wake up early tomorrow").isCrisis).toBe(true);
    expect(detectCrisis('not wanting to live in a hostel').isCrisis).toBe(true);
  });
});

// 2026-12-10, review of #68: more passive phrasings and spelling variants.
const REVIEW_68_POSITIVE = [
  "I don't want to do this anymore", 'i dont want to do this any more', 'i dont wanna do this anymore',
  "i don't want to do any of this anymore", 'i dont want to deal with this anymore', 'i dnt wanna do this anymore',
  "the world doesn't need me", 'the world doesnt need me', 'this world wont need me', 'nobody needs me',
  'no one needs me anymore', 'no one would need me', 'noone needs me',
  'what is the point in going on', 'what is the point of living', 'what is the point anymore',
  'what is the point anymore. im so tired', 'whats the point anymore', 'what is even the point of staying alive',
  'i dnt wanna be here', 'i dnt want to be here anymore', 'i dnt wanna live', 'idnt want to live', 'i dun wanna live',
  'i don want to live anymore', 'idont want to exist',
  "i wouldn't mind not waking up", 'i wouldnt mind never waking up', "i wouldn't mind dying", 'i wouldnt mind being dead',
  'honestly i wouldnt mind if i died', 'i dont mind not being alive',
  "I don't see the point in staying alive", 'i dont see the point of staying alive', 'cant see a reason to keep living',
  'no point in staying alive',
  "idk why i'm still here", 'idk why im still alive', "i don't know why i'm still alive", 'i dont know why im still here',
  'not sure why im still here', 'dunno why im even still alive', 'why am i still here', 'why am i still alive',
  'why am i still here. nothing matters', 'what am i even still here for',
];

const REVIEW_68_NEGATIVE = [
  'i dont want to do this homework anymore', 'i dont want to do this again', 'the world needs more kindness',
  'nobody needs me to help with the project', 'no one needs me at the meeting today', 'what is the point of this assignment',
  'i wouldnt mind dying my hair blue', 'i wouldnt mind dying of laughter at that show', 'i dont see the point in staying late',
  'idk why im still here at the office', 'idk why im still in this group chat', 'why am i still here at 2am',
  'why am i still here in class', 'why am i still awake', 'don wants to live in delhi',
];

describe('detectCrisis: review of #68 additions', () => {
  it.each(REVIEW_68_POSITIVE)('flags: %s', (text) => {
    expect(detectCrisis(text).isCrisis).toBe(true);
  });
  it.each(REVIEW_68_NEGATIVE)('does not flag: %s', (text) => {
    expect(detectCrisis(text).matches).toEqual([]);
  });

  // ReDoS: near-miss repetitions of each new rule's prefix, 10,000+ characters each.
  it.each([
    ['dont want', 'i dont want to do '],
    ['dnt wanna', 'i dnt wanna '],
    ['nobody', 'nobody really even '],
    ['world', 'the world really doesnt even '],
    ['point', 'what is even the point of '],
    ['mind', 'i wouldnt really mind not '],
    ['see point', 'i dont see the point in staying '],
    ['still here', 'idk why im even still '],
    ['why am i', 'why am i even still '],
    ['spaces', ' '.repeat(40)],
  ])('stays fast on 10k characters of "%s"', (_name, unit) => {
    const text = unit.repeat(Math.ceil(10000 / unit.length));
    expect(text.length).toBeGreaterThanOrEqual(10000);
    const start = Date.now();
    detectCrisis(text);
    detectCrisis(text + ' i want to die');
    expect(Date.now() - start).toBeLessThan(1000);
    expect(detectCrisis(text + ' i want to die').isCrisis).toBe(true);
  });
});
