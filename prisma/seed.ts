import bcrypt from 'bcrypt';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import 'dotenv/config';
import { seedTargetAllowed } from '../src/lib/seedGuard';
import { emotionalLabelFor } from '../src/lib/quizScoring';

// Local and CI databases only: see src/lib/seedGuard.ts.
if (!seedTargetAllowed(process.env.DATABASE_URL)) {
  console.error('Refusing to seed: DATABASE_URL is not a local database. The seed is for local and CI databases only.');
  process.exit(1);
}

const isLocalhost = process.env.DATABASE_URL?.includes('localhost') || process.env.DATABASE_URL?.includes('127.0.0.1');
const connectionString = process.env.DATABASE_URL?.split('?')[0];

const pool = new Pool({
  connectionString,
  ssl: isLocalhost ? undefined : { rejectUnauthorized: false }
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const SALT_ROUNDS = 10;

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

const LikertOptions = [
  { label: "Strongly agree", points: 5 },
  { label: "Agree", points: 4 },
  { label: "Neither", points: 3 },
  { label: "Disagree", points: 2 },
  { label: "Strongly disagree", points: 1 }
];

const quizzesToSeed = [
  {
    title: "Emotional check-in",
    description: "A two-minute snapshot. See how you’re really doing, and watch it shift over the weeks.",
    category: "Wellbeing",
    maxScore: 30,
    questions: [
      { text: "I feel like my daily load is comfortable and manageable." },
      { text: "I wake up feeling fresh, rested, and recharged." },
      { text: "My mind feels quiet, calm, and able to settle easily." },
      { text: "I feel genuinely connected to the people around me." },
      { text: "My mood feels steady, and I can roll with small setbacks." },
      { text: "I am kind and understanding with myself when things go wrong." },
      { text: "I feel hopeful and quietly positive about what lies ahead." }
    ],
    options: LikertOptions
  },
  {
    title: "Mood snapshot",
    description: "A one-tap picture check. Fast, honest, and it adds a tile to your moodboard.",
    category: "Quick",
    maxScore: 100,
    questions: [
      { text: "Which feels most like right now?" }
    ],
    options: [
      { label: "Bright", points: 88 },
      { label: "Steady", points: 64 },
      { label: "Tangled", points: 40 },
      { label: "Heavy", points: 20 },
      { label: "Tender", points: 48 },
      { label: "Wired", points: 55 }
    ]
  },
  {
    title: "Mental load",
    description: "A brief self-reflection checking the weight of your daily to-do list.",
    category: "Mind & mood",
    maxScore: 20,
    questions: [
      { text: "My daily workload feels comfortable and manageable." },
      { text: "I rarely feel like I am playing catch-up with my tasks." },
      { text: "I have only a few mental tabs open in my head right now." },
      { text: "I can easily put down my responsibilities and rest when needed." }
    ],
    options: LikertOptions
  },
  {
    title: "Headspace",
    description: "Understand how busy or calm your thoughts feel under focus.",
    category: "Mind & mood",
    maxScore: 25,
    questions: [
      { text: "My mind feels quiet and calm today." },
      { text: "I find it easy to quiet my thoughts and stop overthinking." },
      { text: "At night, my thoughts settle down easily and let me sleep." },
      { text: "I find it easy to focus on one task at a time." },
      { text: "I feel like I have enough space in my head to think clearly." }
    ],
    options: LikertOptions
  },
  {
    title: "Your circle",
    description: "Reflect on connection, belonging, and your campus support network.",
    category: "Wellbeing",
    maxScore: 25,
    questions: [
      { text: "I've got people in my life I can be completely real with." },
      { text: "I feel like I belong and fit in here." },
      { text: "Reaching out when I'm struggling feels doable." },
      { text: "When something good happens, I have people to share it with." },
      { text: "I feel understood and gotten by those around me." }
    ],
    options: LikertOptions
  },
  {
    title: "Running on empty",
    description: "Reflect on fatigue, pacing, and sleep sustainability.",
    category: "Wellbeing",
    maxScore: 25,
    questions: [
      { text: "I wake up feeling rested and refreshed after sleeping." },
      { text: "I have steady energy for the things that matter to me." },
      { text: "I take regular, proper breaks to recharge." },
      { text: "My current pace feels steady and sustainable." },
      { text: "I find that rest actually helps me feel recharged." }
    ],
    options: LikertOptions
  },
  {
    title: "Signature strengths",
    description: "Your top character strengths: the qualities you lead with, on a card made to share.",
    category: "Strengths",
    maxScore: 100,
    questions: [
      { text: "I light up at new things - questions, ideas, and rabbit holes." },
      { text: "I prefer to go deep rather than wide to actually understand things." },
      { text: "I would rather make or build things than just talk about them." },
      { text: "I notice when someone is off and try to make them feel safe." },
      { text: "I say the real thing kindly so people know where they stand." },
      { text: "I naturally act as the one who keeps my group of people together." },
      { text: "I bend without breaking, and hard days don't take me all the way down." },
      { text: "I follow through and keep going even when it stops being fun." },
      { text: "I do the scary thing anyway - the email, the talk, or the ask." },
      { text: "I catch and appreciate the small good things others scroll past." },
      { text: "I have a strong sense of what's right and I stick to it." },
      { text: "I bring lightness and help people not carry things so heavily." }
    ],
    options: LikertOptions
  },
  {
    title: "Personality profile",
    description: "Five core traits that add up to an archetype that’s unmistakably you.",
    category: "Identity",
    maxScore: 100,
    questions: [
      { text: "I love trying new experiences and ideas." },
      { text: "I have a vivid imagination and enjoy abstract thinking." },
      { text: "I get things done and like to be organised." },
      { text: "I follow through on what I plan to do." },
      { text: "I feel energised around other people." },
      { text: "I start conversations and enjoy being social." },
      { text: "I’m considerate and care about others’ feelings." },
      { text: "I trust people and assume the best in them." },
      { text: "I stay calm and steady under pressure." },
      { text: "I rarely let small setbacks rattle me." }
    ],
    options: LikertOptions
  },
  {
    title: "What matters most",
    description: "A quick this-or-that that reveals the values you quietly lead with.",
    category: "Values",
    maxScore: 100,
    questions: [
      { text: "A surprising adventure vs. A safe, settled plan" },
      { text: "Deep time with one friend vs. Winning at something hard" },
      { text: "Total freedom to choose vs. Learning and growing" },
      { text: "Trying something risky vs. Helping someone you love" },
      { text: "Being recognised for your work vs. A calm, secure week" },
      { text: "Mastering a new skill vs. Doing it your own way" },
      { text: "A loyal close circle vs. An open road, no plan" },
      { text: "Becoming wiser vs. Achieving a big goal" }
    ],
    options: [
      { label: "Option A", points: 1 },
      { label: "Option B", points: 1 }
    ]
  },
  {
    title: "Strength & shadow",
    description: "Your greatest strength and its flip side: usually the same trait, turned up.",
    category: "Insight",
    maxScore: 100,
    questions: [
      { text: "I deeply feel what the people around me are feeling." },
      { text: "I notice straight away when someone’s a bit off." },
      { text: "I push hard to reach the goals I set." },
      { text: "I’m driven to accomplish and make progress." },
      { text: "I like doing things my own way, on my own terms." },
      { text: "I resist being boxed in by rules or routine." },
      { text: "I work hard to keep everyone around me happy." },
      { text: "I’ll smooth things over to avoid conflict." }
    ],
    options: LikertOptions
  },
  {
    title: "Your season",
    description: "A 90-second read on the self-discovery season you are currently in.",
    category: "Reflective",
    maxScore: 4,
    questions: [
      { text: "Resting / pulling inward vs. Out in the world" },
      { text: "Rebuilding, finding footing vs. Changing, in transition" },
      { text: "Low and quiet energy vs. Growing energy again" },
      { text: "Quiet reflection vs. Action and motion" }
    ],
    options: [
      { label: "Option A", points: 1 },
      { label: "Option B", points: 1 }
    ]
  }
];

// Mood snapshot stores the tone of the picked option (MOOD_OPTIONS in src/lib/quizScoring.ts).
const MOCK_MOOD_TONES = [88, 64, 55, 48, 40, 20];
const FIXED_100_QUIZZES = new Set(["Signature strengths", "Personality profile", "What matters most", "Strength & shadow"]);

/** A score the scoring code could have produced, with the six Emotional check-in answers behind it. */
function mockScore(quizTitle: string, maxScore: number): { score: number; responses?: number[] } {
  if (quizTitle === "Emotional check-in") {
    const responses = Array.from({ length: 6 }, () => randomInt(2, 5));
    return { score: responses.reduce((a, b) => a + b, 0), responses };
  }
  if (quizTitle === "Mood snapshot") return { score: MOCK_MOOD_TONES[randomInt(0, MOCK_MOOD_TONES.length - 1)] };
  // The scoring code stores 100 for every result of these four.
  if (FIXED_100_QUIZZES.has(quizTitle)) return { score: 100 };
  return { score: randomInt(Math.round(maxScore * 0.4), maxScore) };
}

function getMockClassification(quizTitle: string, score: number, responses?: number[]): string {
  if (quizTitle === "Emotional check-in") {
    // The label the scoring code gives this total (six answers, out of 30).
    const label = emotionalLabelFor(score);

    return JSON.stringify({
      classification: label,
      aiFeedback: {
        headline: label === "Feeling steady" ? "Steady flow" : label === "Mostly okay" ? "Steering through standard days" : "Feeling a bit weighed down",
        narrative: label === "Feeling steady" ? "You have a solid rhythm going. Your energy and connections feel supportive." : "Things are a bit mixed. You have steady moments but are carrying a noticeable load.",
        tip: "Write down three small things that helped you breathe easier today.",
        insights: [
          "Your connections provide a real sense of belonging right now.",
          "Morning routine adjustments could help you feel more rested."
        ]
      },
      answers: {
        scores: { "Breathing room": Math.round(score * 2.8), "Rested": Math.round(score * 2.5) },
        summary: label,
        responses: responses ?? [4, 3, 3, 4, 4, 3]
      }
    });
  } else if (quizTitle === "Mood snapshot") {
    const label = ({ 88: "Bright", 64: "Steady", 55: "Wired", 48: "Tender", 40: "Tangled", 20: "Heavy" } as Record<number, string>)[score] ?? "Steady";

    return JSON.stringify({
      classification: label,
      aiFeedback: {
        headline: `A ${label.toLowerCase()} snapshot`,
        narrative: `You checked in as feeling ${label.toLowerCase()}. Sitting in this space for a moment is fine.`,
        tip: "Notice the feeling without trying to change it immediately.",
        insights: ["This snapshot is part of a moving picture. Tomorrow could feel different."]
      },
      answers: {
        label,
        tone: score
      }
    });
  } else {
    // Mental load
    const pct = (score / 20) * 100;
    let label = "Steady";
    if (pct >= 75) label = "Excellent";
    else if (pct >= 50) label = "Steady";
    else label = "Taking Care";

    return JSON.stringify({
      classification: label,
      aiFeedback: {
        headline: label === "Excellent" ? "Light load" : label === "Steady" ? "Manageable pacing" : "Tabs piling up",
        narrative: "Your daily workload is in focus. Checking how much you carry helps you pace yourself.",
        tip: "Pick one task to delay or delegate today.",
        insights: ["Your focus is steady, but screen time limits might buy back energy."]
      },
      answers: {
        scores: { "Breathing room": Math.round(score * 5) },
        summary: label,
        responses: [4, 3, 3, 4]
      }
    });
  }
}

async function main() {
  console.log('🌱 Starting seed...');

  // SAFETY: No deleteMany() cleanups to preserve existing student accounts, check-ins, feedbacks, and submissions!

  // 1. Seed Quizzes conditionally (Upsert-like checking)
  const seededQuizzes: Record<string, any> = {};
  for (const qDef of quizzesToSeed) {
    let quiz = await prisma.quiz.findFirst({
      where: { title: qDef.title }
    });

    if (!quiz) {
      quiz = await prisma.quiz.create({
        data: {
          title: qDef.title,
          description: qDef.description,
          category: qDef.category,
          totalQuestions: qDef.questions.length,
          maxScore: qDef.maxScore
        }
      });
      console.log(`✅ Created Quiz: ${quiz.title}`);
    } else {
      quiz = await prisma.quiz.update({
        where: { id: quiz.id },
        data: {
          description: qDef.description,
          category: qDef.category,
          totalQuestions: qDef.questions.length,
          maxScore: qDef.maxScore
        }
      });
      console.log(`✨ Updated Quiz: ${quiz.title}`);
    }
    seededQuizzes[qDef.title] = quiz;

    // Sync Questions conditionally
    for (let i = 0; i < qDef.questions.length; i++) {
      const qText = qDef.questions[i].text;
      let question = await prisma.question.findFirst({
        where: { quizId: quiz.id, index: i }
      });

      if (!question) {
        question = await prisma.question.create({
          data: {
            quizId: quiz.id,
            index: i,
            text: qText,
            type: "MULTIPLE_CHOICE",
            options: {
              create: qDef.options.map(opt => ({
                label: opt.label,
                points: opt.points
              }))
            }
          }
        });
      } else {
        question = await prisma.question.update({
          where: { id: question.id },
          data: {
            text: qText
          }
        });
      }
    }
  }

  // 2. Create 1 mock university conditionally
  // `name` and `domain` are both @unique, and this row has existed under
  // wellmindly.edu on older databases. Looking up by domain and then creating by
  // name meant the create collided on `name` and aborted the whole seed, so the
  // lookup key has to be the same key we create with.
  const university = await prisma.university.upsert({
    where: { name: 'Wellmindly University' },
    update: { verified: true },
    create: {
      name: 'Wellmindly University',
      domain: 'wellmindly.com',
      verified: true,
    },
  });
  console.log(`✅ University: ${university.name} (id: ${university.id})`);

  // Kept deliberately: the block that used to be here looked up the same domain
  // the row above had just taken, so it never created a second university and
  // every consumer below already resolved to this one.
  const universityCom = university;
  console.log(`✅ University Com: ${universityCom.name} (id: ${universityCom.id})`);

  // 3. Create 5 mock student accounts conditionally
  const students = [
    { firstName: 'Alice', lastName: 'Johnson', email: 'alice@wellmindly.com' },
    { firstName: 'Bob', lastName: 'Smith', email: 'bob@wellmindly.com' },
    { firstName: 'Carol', lastName: 'Williams', email: 'carol@wellmindly.com' },
    { firstName: 'David', lastName: 'Brown', email: 'david@wellmindly.com' },
    { firstName: 'Eva', lastName: 'Davis', email: 'eva@wellmindly.com' },
  ];

  const targetQuizzes = ["Emotional check-in", "Mood snapshot", "Mental load"];

  for (const s of students) {
    let student = await prisma.user.findUnique({
      where: { email: s.email }
    });

    if (!student) {
      const passwordHash = await bcrypt.hash('Password123!', SALT_ROUNDS);
      student = await prisma.user.create({
        data: {
          email: s.email,
          passwordHash,
          firstName: s.firstName,
          lastName: s.lastName,
          role: 'STUDENT',
          universityId: university.id,
        },
      });
      console.log(`✅ Seeded Student: ${student.firstName} ${student.lastName}`);

      // 4. Generate random staggered quiz result histories only for newly-seeded students
      for (const qTitle of targetQuizzes) {
        const targetQuiz = seededQuizzes[qTitle];
        if (targetQuiz) {
          // Generate 3 entries per quiz staggered over 14 days
          for (let dayAgo = 12; dayAgo >= 0; dayAgo -= 5) {
            const { score, responses } = mockScore(qTitle, targetQuiz.maxScore);
            const classification = getMockClassification(qTitle, score, responses);
            const completedAt = new Date();
            completedAt.setDate(completedAt.getDate() - dayAgo - randomInt(0, 2));

            await prisma.quizResult.create({
              data: {
                userId: student.id,
                quizId: targetQuiz.id,
                overallScore: score,
                classification,
                completedAt,
              },
            });
          }
        }
      }
      console.log(`   📊 Created staggered mock quiz results for newly created student: ${student.firstName}`);
    } else {
      console.log(`ℹ️ Student ${student.firstName} ${student.lastName} already exists. Skipping results generation to preserve data.`);
    }
  }

  // 5. Create 1 admin account conditionally
  const adminEmails = ['admin@wellmindly.com'];
  for (const adminEmail of adminEmails) {
    let admin = await prisma.user.findUnique({
      where: { email: adminEmail }
    });
    if (!admin) {
      const adminPasswordHash = await bcrypt.hash('AdminPass123!', SALT_ROUNDS);
      admin = await prisma.user.create({
        data: {
          email: adminEmail,
          passwordHash: adminPasswordHash,
          firstName: 'Super',
          lastName: 'Admin',
          role: 'ADMIN',
        },
      });
      console.log(`✅ Admin: ${admin.firstName} ${admin.lastName} (${adminEmail})`);
    } else {
      console.log(`ℹ️ Admin ${adminEmail} already exists. Skipping.`);
    }
  }

  // 5.5 Create 1 university staff account conditionally
  let universityUser = await prisma.user.findUnique({
    where: { email: 'university@wellmindly.com' }
  });
  if (!universityUser) {
    const uniPasswordHash = await bcrypt.hash('AdminPass123!', SALT_ROUNDS);
    universityUser = await prisma.user.create({
      data: {
        email: 'university@wellmindly.com',
        passwordHash: uniPasswordHash,
        firstName: 'University',
        lastName: 'Admin',
        role: 'UNIVERSITY',
        universityId: university.id,
      },
    });
    console.log(`✅ University Admin: ${universityUser.firstName} ${universityUser.lastName} (id: ${universityUser.id})`);
  } else {
    console.log(`ℹ️ University Admin ${universityUser.firstName} already exists. Skipping.`);
  }

  let universityUserCom = await prisma.user.findUnique({
    where: { email: 'university@wellmindly.com' }
  });
  if (!universityUserCom) {
    const uniPasswordHash = await bcrypt.hash('AdminPass123!', SALT_ROUNDS);
    universityUserCom = await prisma.user.create({
      data: {
        email: 'university@wellmindly.com',
        passwordHash: uniPasswordHash,
        firstName: 'University',
        lastName: 'Admin',
        role: 'UNIVERSITY',
        universityId: universityCom.id,
      },
    });
    console.log(`✅ University Admin (Com): ${universityUserCom.firstName} ${universityUserCom.lastName} (id: ${universityUserCom.id})`);
  } else {
    console.log(`ℹ️ University Admin (Com) ${universityUserCom.firstName} already exists. Skipping.`);
  }

  // 6. Seed TalkRooms conditionally
  const defaultRooms = [
    { name: "Academic Pressure", description: "Exam stress, grades, workload, and finding your rhythm." },
    { name: "Social & Loneliness", description: "Making friends, feeling isolated, and fitting in." },
    { name: "Stress & Overwhelm", description: "When everything piles up and it feels hard to catch your breath." },
    { name: "General Reflection", description: "Quiet thoughts, late-night ponderings, and whatever is on your mind." }
  ];

  // This array was declared and never written, so TalkRoom stayed empty on every
  // database and GET /talk/rooms correctly returned [] — TalkMindly rendered a blank
  // screen with no failing request to point at. `name` is @unique, so upsert is the
  // conditional part: re-running the seed neither duplicates a room nor reactivates
  // one an admin has deliberately turned off.
  console.log('🌱 Seeding TalkRooms...');
  for (const room of defaultRooms) {
    const created = await prisma.talkRoom.upsert({
      where: { name: room.name },
      update: { description: room.description },
      create: { name: room.name, description: room.description },
    });
    console.log(`✅ TalkRoom: ${created.name} (active: ${created.isActive})`);
  }

  // 7. Seed Test Counselors
  console.log('🌱 Seeding Test Counselors...');
  const testCounselors = [
    {
      firstName: 'Jai',
      lastName: 'Malani',
      email: 'jmalani44@gmail.com',
      password: 'CounselorPass123!',
      credentials: 'M.Sc. Clinical Psychology, Licensed Counselor',
      specializations: ['Anxiety', 'Student stress', 'CBT', 'Stress Management'],
      bio: 'Licensed counselor who helps students handle stress, anxiety and low mood.',
      avatarUrl: 'https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?w=400&auto=format&fit=crop&q=80',
    },
    {
      firstName: 'Kriti',
      lastName: 'Sapra',
      email: 'kritisapra@wellmindly.com',
      password: 'Wellmindly@123',
      credentials: 'PhD Scholar in Psychology (KGMU), Masters in Psychology (Dr B.R. Ambedkar Univ)',
      specializations: ['Adolescent counseling', 'Stress Management', 'Problematic Internet/Technology Use', 'Interpersonal & Adjustment Concerns', 'CBT'],
      bio: 'Psychologist working with adolescents and adults on stress, emotions and personal growth. Experienced in psychological assessment, with a client-centered approach that helps people cope and recover from setbacks.',
      avatarUrl: 'https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?w=400&auto=format&fit=crop&q=80',
    },
    {
      firstName: 'Shivangi',
      lastName: 'Dadhich',
      email: 'shivangidadhich@wellmindly.com',
      password: 'Wellmindly@123',
      credentials: "Dual Master's degrees in Development Studies and Psychology | Founder of 'Heal With Shivangi'",
      specializations: ['Mindset Counseling', 'Holistic Healing', 'Emotional health', 'Personal change', 'Access Bars'],
      bio: 'Shivangi blends her background in psychology with a deep commitment to social change. She has collaborated with global organizations like UNICEF, UNFPA, and Oxfam on projects impacting community work. As a mindset counselor, she helps people build confidence, cope with setbacks and understand themselves better.',
      avatarUrl: 'https://images.unsplash.com/photo-1580489944761-15a19d654956?w=400&auto=format&fit=crop&q=80',
    },
    {
      firstName: 'Samreen',
      lastName: 'Taneja',
      email: 'samreentaneja@wellmindly.com',
      password: 'Wellmindly@123',
      credentials: 'M.A. in Clinical Psychology (Amity University Lucknow), CBT Certified Counsellor (Socially Souled)',
      specializations: ['Anxiety', 'Stress Management', 'Emotional Regulation', 'Crisis Support', 'Psychological Testing', 'CBT'],
      bio: 'Samreen is a dedicated psychologist with experience in individual counselling, crisis intervention, and tele-counselling. She focuses on creating a safe, empathetic, and structured environment for clients to address emotional and psychological challenges.',
      avatarUrl: 'https://images.unsplash.com/photo-1567532939604-b6b5b0db2604?w=400&auto=format&fit=crop&q=80',
    },
    {
      firstName: 'Richa',
      lastName: 'Khanna Bose',
      email: 'richakhannabose@wellmindly.com',
      password: 'Wellmindly@123',
      credentials: 'Master of Psychology (IGNOU - Pursuing), PG Diploma in Counselling Skills (TISS, Mumbai)',
      specializations: ['Anxiety & Depression', 'Stress Management', 'CBT', 'Solution-Focused Therapy', 'Narrative Therapy', 'Somatic Therapy'],
      bio: 'Richa is a counselor providing individual therapy to adults. She combines her psychological training with over a decade of corporate experience to offer a practical, empathetic approach to how people are feeling.',
      avatarUrl: 'https://images.unsplash.com/photo-1544005313-94ddf0286df2?w=400&auto=format&fit=crop&q=80',
    },
    {
      firstName: 'Varisha',
      lastName: 'Nigar',
      email: 'varishanigar@wellmindly.com',
      password: 'Wellmindly@123',
      credentials: 'M.A. Psychology (University of Lucknow - Pursuing), Bachelor of Education',
      specializations: ['Psychology Mentorship', 'Emotional health education', 'Self-confidence research', 'Peer Support'],
      bio: 'Varisha is a dedicated academic and psychology professional with a strong foundation in psychology education and research. She has a proven track record of providing personalized academic support and mentorship to help students master complex psychological concepts.',
      avatarUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=400&auto=format&fit=crop&q=80',
    },
    {
      firstName: 'Vinayak',
      lastName: 'Katyayan',
      email: 'vinayakkatyayan@wellmindly.com',
      password: 'Wellmindly@123',
      credentials: 'PhD Scholar in Psychology (KGMU), Clinical Research Associate',
      specializations: ['Youth counseling', 'Clinical Psychology', 'Structured Recovery', 'Evidence-Based Care', 'Whole-person care'],
      bio: 'Vinayak Katyayan is a practicing Clinical Psychologist and PhD Scholar at King George\'s Medical University (KGMU). He combines high-level clinical assessment and research with a dedicated focus on long-term emotional health and recovery for young adults.',
      avatarUrl: 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=400&auto=format&fit=crop&q=80',
    },
    {
      firstName: 'Garvita',
      lastName: 'Singh',
      email: 'garvitasingh@wellmindly.com',
      password: 'Wellmindly@123',
      credentials: 'Ph.D. in Psychology (Pursuing), 9+ Years Experience in Psychology Education',
      specializations: ['Youth counseling', 'Adolescent Expertise', 'Coping skills', 'Stress Management', 'Holistic Growth'],
      bio: 'Garvita Singh is a dedicated educator with over nine years of experience teaching Psychology. Currently pursuing a Ph.D. in Psychology, she focuses on creating supportive environments that help young people grow academically and personally through an approachable, student-centered style.',
      avatarUrl: 'https://images.unsplash.com/photo-1573497019940-1c28c88b4f3e?w=400&auto=format&fit=crop&q=80',
    },
    {
      firstName: 'Jairus',
      lastName: 'Rohan',
      email: 'jairusrohan@wellmindly.com',
      password: 'Wellmindly@123',
      credentials: 'RBT #RBT-22-251913, Diploma in Special Education (ADHD, Autism, Learning Disabilities)',
      specializations: ['Behavioral Health', 'ABA Therapy', 'Neurodiversity (Autism/ADHD)', 'Skill Building', 'Sensory Integration'],
      bio: 'Jairus is a compassionate behavioral professional dedicated to supporting youth with diverse needs. With extensive experience in ABA therapy and special education, he focuses on improving quality of life through personalized learning plans, positive reinforcement, and emotional regulation.',
      avatarUrl: 'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=400&auto=format&fit=crop&q=80',
    },
  ];

  for (const cData of testCounselors) {
    let user = await prisma.user.findUnique({ where: { email: cData.email } });
    const passwordHash = await bcrypt.hash(cData.password || 'CounselorPass123!', SALT_ROUNDS);

    if (!user) {
      user = await prisma.user.create({
        data: {
          email: cData.email,
          passwordHash,
          firstName: cData.firstName,
          lastName: cData.lastName,
          role: 'COUNSELOR',
          timezone: 'UTC',
        },
      });

      const profile = await prisma.counselorProfile.create({
        data: {
          userId: user.id,
          credentials: cData.credentials,
          specializations: cData.specializations,
          bio: cData.bio,
          avatarUrl: cData.avatarUrl,
          status: 'ACTIVE',
        },
      });

      // Add weekly recurring availability (Mon-Sun 08:00 - 18:00 UTC)
      for (let day = 0; day <= 6; day++) {
        await prisma.counselorAvailability.create({
          data: {
            counselorId: profile.id,
            dayOfWeek: day,
            startTime: '08:00',
            endTime: '18:00',
            slotDurationMins: 60,
            isAvailable: true,
          },
        });
      }

      console.log(`✅ Created Counselor: ${user.firstName} ${user.lastName} (${cData.email})`);
    } else {
      // Ensure existing user password & active profile are up to date
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash, role: 'COUNSELOR' },
      });
      const profile = await prisma.counselorProfile.upsert({
        where: { userId: user.id },
        update: {
          credentials: cData.credentials,
          specializations: cData.specializations,
          bio: cData.bio,
          avatarUrl: cData.avatarUrl,
          status: 'ACTIVE',
        },
        create: {
          userId: user.id,
          credentials: cData.credentials,
          specializations: cData.specializations,
          bio: cData.bio,
          avatarUrl: cData.avatarUrl,
          status: 'ACTIVE',
        },
      });

      // Update counselor availability to 08:00 - 18:00 UTC
      await prisma.counselorAvailability.deleteMany({ where: { counselorId: profile.id } });
      for (let day = 0; day <= 6; day++) {
        await prisma.counselorAvailability.create({
          data: {
            counselorId: profile.id,
            dayOfWeek: day,
            startTime: '08:00',
            endTime: '18:00',
            slotDurationMins: 60,
            isAvailable: true,
          },
        });
      }

      console.log(`ℹ️ Updated Counselor ${cData.email} profile, password & availability (08:00 - 18:00 UTC).`);
    }
  }

  // 8. Demo-shaped operational data.
  //
  // Everything above seeds accounts and catalogue rows, which left sessions,
  // notes, both feedback tables, check-ins, TalkMindly content, contact
  // requests, notifications, audit logs and invitations empty on every fresh
  // database. The counselor Sessions page, the admin KPIs and the moderation
  // queue then render blank, which is indistinguishable from broken.
  //
  // Fixed ids keep this idempotent: re-running upserts the same rows rather
  // than stacking new ones.
  console.log('\n🌱 Seeding demo sessions, feedback, check-ins and activity...');

  const DEMO = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  const byEmail = async (email: string) =>
    prisma.user.findUnique({ where: { email } });

  const profileFor = async (email: string) => {
    const u = await byEmail(email);
    if (!u) return null;
    return prisma.counselorProfile.findUnique({ where: { userId: u.id } });
  };

  const [alice, bob, carol, adminUser] = await Promise.all([
    byEmail('alice@wellmindly.com'),
    byEmail('bob@wellmindly.com'),
    byEmail('carol@wellmindly.com'),
    byEmail('admin@wellmindly.com'),
  ]);
  const [vinayak, kriti] = await Promise.all([
    profileFor('vinayakkatyayan@wellmindly.com'),
    profileFor('kritisapra@wellmindly.com'),
  ]);

  if (!alice || !bob || !carol || !adminUser || !vinayak || !kriti) {
    console.log('⚠️  Skipping demo activity: expected seed accounts are missing.');
  } else {
    // Sessions are hour-aligned one-hour blocks inside the 08:00-18:00 UTC working
    // window everywhere else in the product, and the booking validator now rejects
    // anything else - so the demo data has to look the same. A raw `now + h` gave
    // times like `06:34:18.029`, which the counselor dashboard renders verbatim
    // ("Sun, 30 Aug 2026 08:34:18 GMT") and which sit outside the counselor's own
    // availability. Snap down to the hour, then move forward into the window if
    // needed - forward only, so the confirmed session deliberately placed beyond
    // the reminder service's 24 h band stays beyond it, and past sessions stay past.
    const hoursFromNow = (h: number) => {
      const d = new Date(Date.now() + h * 60 * 60 * 1000);
      d.setUTCMinutes(0, 0, 0);
      const hour = d.getUTCHours();
      if (hour < 8) {
        d.setUTCHours(8);
      } else if (hour > 17) {
        d.setUTCDate(d.getUTCDate() + 1);
        d.setUTCHours(8);
      }
      return d;
    };
    const jitsi = (n: number) => `https://meet.jit.si/wellmindly-counseling-${DEMO(n)}`;

    // Six sessions covering the statuses the portals actually branch on: two
    // finished ones to hang notes and feedback off, one upcoming confirmed one
    // for the "next session" cards, one pending request, one cancellation and
    // one no-show so the counselor and admin stats are not uniformly perfect.
    // The confirmed session sits 26 h out, deliberately outside the reminder
    // service's 24 h band, so a scheduler left on cannot mail anyone.
    const sessions = [
      { n: 1, studentId: alice.id, counselorId: vinayak.id, startsIn: -7 * 24, status: 'COMPLETED' as const },
      { n: 2, studentId: bob.id, counselorId: vinayak.id, startsIn: -3 * 24, status: 'COMPLETED' as const },
      { n: 3, studentId: alice.id, counselorId: vinayak.id, startsIn: 26, status: 'CONFIRMED' as const },
      { n: 4, studentId: carol.id, counselorId: kriti.id, startsIn: 3 * 24, status: 'PENDING' as const },
      {
        n: 5,
        studentId: bob.id,
        counselorId: kriti.id,
        startsIn: -2 * 24,
        status: 'CANCELLED_BY_STUDENT' as const,
        cancellationReason: 'Clashed with a rescheduled lab session.',
      },
      { n: 6, studentId: carol.id, counselorId: vinayak.id, startsIn: -5 * 24, status: 'NO_SHOW' as const },
    ];

    for (const s of sessions) {
      const startTime = hoursFromNow(s.startsIn);
      const endTime = new Date(startTime.getTime() + 60 * 60 * 1000);
      await prisma.counselorSession.upsert({
        where: { id: DEMO(s.n) },
        update: { startTime, endTime, status: s.status },
        create: {
          id: DEMO(s.n),
          studentId: s.studentId,
          counselorId: s.counselorId,
          startTime,
          endTime,
          status: s.status,
          meetingLink: jitsi(s.n),
          cancellationReason: s.cancellationReason ?? null,
        },
      });
    }
    console.log(`✅ Sessions: ${sessions.length} across COMPLETED / CONFIRMED / PENDING / CANCELLED / NO_SHOW`);

    // Session notes: one finished note per completed session, one draft, and a
    // short note on the no-show so the notes list is not uniform.
    const notes = [
      {
        n: 11, sessionId: DEMO(1), counselorId: vinayak.id, studentId: alice.id, isDraft: false,
        title: 'First session — settling in',
        content: 'Discussed exam-period sleep disruption and the workload pattern behind it. Agreed on a wind-down routine and a check-in next week. Student engaged well and set her own goal.',
      },
      {
        n: 12, sessionId: DEMO(1), counselorId: vinayak.id, studentId: alice.id, isDraft: true,
        title: 'Follow-up plan (draft)',
        content: 'Draft: revisit the sleep log, and introduce a short grounding exercise if the workload spike continues into next month.',
      },
      {
        n: 13, sessionId: DEMO(2), counselorId: vinayak.id, studentId: bob.id, isDraft: false,
        title: 'Social anxiety around group work',
        content: 'Explored avoidance of group presentations. Introduced a graded exposure plan starting with small-group contributions. Student agreed to try one contribution before the next session.',
      },
      {
        n: 14, sessionId: DEMO(6), counselorId: vinayak.id, studentId: carol.id, isDraft: false,
        title: 'No-show — followed up',
        content: 'Student did not join. Sent a follow-up offering a rebooking; no concern flagged.',
      },
    ];
    for (const note of notes) {
      await prisma.sessionNote.upsert({
        where: { id: DEMO(note.n) },
        update: { title: note.title, content: note.content, isDraft: note.isDraft },
        create: {
          id: DEMO(note.n),
          sessionId: note.sessionId,
          counselorId: note.counselorId,
          studentId: note.studentId,
          title: note.title,
          content: note.content,
          isPrivate: true,
          isDraft: note.isDraft,
        },
      });
    }
    console.log(`✅ Session notes: ${notes.length} (one draft included)`);

    // Both feedback sides on session 1, student-only on session 2. The gap is
    // deliberate: the admin dual-feedback tab has an "awaiting the other side"
    // state that never appears if every session is fully rated.
    await prisma.studentFeedback.upsert({
      where: { sessionId: DEMO(1) },
      update: { rating: 5 },
      create: {
        sessionId: DEMO(1), counselorId: vinayak.id, studentId: alice.id, rating: 5,
        comments: 'Felt genuinely listened to. The wind-down routine has already helped.',
        answers: { heard: 5, wouldReturn: 5, helpfulness: 5 },
      },
    });
    await prisma.counselorFeedback.upsert({
      where: { sessionId: DEMO(1) },
      update: { rating: 4 },
      create: {
        sessionId: DEMO(1), counselorId: vinayak.id, studentId: alice.id, rating: 4,
        summaryNote: 'Productive first session. Student is motivated and set her own goal; no risk indicators.',
        answers: { engagement: 5, riskFlag: false, followUpNeeded: true },
      },
    });
    await prisma.studentFeedback.upsert({
      where: { sessionId: DEMO(2) },
      update: { rating: 4 },
      create: {
        sessionId: DEMO(2), counselorId: vinayak.id, studentId: bob.id, rating: 4,
        comments: 'Useful, though I would like more practical steps next time.',
        answers: { heard: 4, wouldReturn: 4, helpfulness: 4 },
      },
    });
    console.log('✅ Feedback: 2 student, 1 counselor (session 2 deliberately awaits the counselor side)');

    // A week of check-ins for Alice and a shorter run for Bob, so the dashboard
    // mood trend and the admin wellbeing KPIs have a real series to draw.
    // DailyCheckin has no natural unique key, so seeded rows are replaced
    // wholesale rather than appended to on a re-run.
    for (const [student, days] of [[alice, 14] as const, [bob, 6] as const]) {
      await prisma.dailyCheckin.deleteMany({ where: { userId: student.id } });
      for (let dayAgo = days; dayAgo >= 0; dayAgo--) {
        const createdAt = new Date();
        createdAt.setDate(createdAt.getDate() - dayAgo);
        createdAt.setHours(9, randomInt(0, 45), 0, 0);
        await prisma.dailyCheckin.create({
          data: { userId: student.id, rating: randomInt(2, 5), createdAt },
        });
      }
    }
    console.log('✅ Daily check-ins: 15 days for Alice, 7 for Bob');

    // TalkMindly content. Bob and Carol get talk profiles so their posts carry a
    // stable nickname; Alice deliberately keeps none, so the anonymous-profile
    // onboarding step can still be walked through on the main demo account.
    await prisma.user.update({
      where: { id: bob.id },
      data: { talkNickname: 'QuietOwl42', talkAvatar: 'owl', talkTermsAccepted: true },
    });
    await prisma.user.update({
      where: { id: carol.id },
      data: { talkNickname: 'SteadyFox17', talkAvatar: 'fox', talkTermsAccepted: true },
    });

    const roomByName = async (name: string) => prisma.talkRoom.findUnique({ where: { name } });
    const [academic, social, stress, general] = await Promise.all([
      roomByName('Academic Pressure'),
      roomByName('Social & Loneliness'),
      roomByName('Stress & Overwhelm'),
      roomByName('General Reflection'),
    ]);

    const talkNotes = [
      { n: 21, room: academic, author: bob, nickname: 'QuietOwl42', avatar: 'owl', status: 'APPROVED' as const, meToo: 12, content: 'Three deadlines in one week and I keep opening my laptop and just staring at it. Anyone else freeze like this?' },
      { n: 22, room: academic, author: carol, nickname: 'SteadyFox17', avatar: 'fox', status: 'APPROVED' as const, meToo: 5, content: 'What actually helped me was writing the smallest possible next step on a sticky note. Not the whole essay. Just the next sentence.' },
      { n: 23, room: social, author: carol, nickname: 'SteadyFox17', avatar: 'fox', status: 'APPROVED' as const, meToo: 21, content: 'Second year and I still eat lunch alone most days. It is not dramatic, it is just quiet in a way I did not expect.' },
      { n: 24, room: stress, author: bob, nickname: 'QuietOwl42', avatar: 'owl', status: 'APPROVED' as const, meToo: 8, content: 'Chest tight all week. Booked a session with a counselor here, which felt like a bigger step than it sounds.' },
      { n: 25, room: general, author: carol, nickname: 'SteadyFox17', avatar: 'fox', status: 'APPROVED' as const, meToo: 3, content: 'Small win: I went to bed before 1am four nights in a row. Logging it here so it counts.' },
      { n: 26, room: stress, author: bob, nickname: 'QuietOwl42', avatar: 'owl', status: 'FLAGGED' as const, meToo: 0, reported: true, content: 'This one is seeded as reported and flagged so the moderation queue has something real to act on.' },
    ];

    for (const note of talkNotes) {
      if (!note.room) continue;
      await prisma.talkNote.upsert({
        where: { id: DEMO(note.n) },
        update: { content: note.content, status: note.status, meTooCount: note.meToo, isReported: note.reported ?? false },
        create: {
          id: DEMO(note.n), roomId: note.room.id, userId: note.author.id,
          nickname: note.nickname, avatar: note.avatar, content: note.content,
          status: note.status, meTooCount: note.meToo, isReported: note.reported ?? false,
          moderationReason: note.status === 'FLAGGED' ? 'Reported by a student; awaiting admin review.' : null,
        },
      });
    }
    console.log(`✅ TalkMindly notes: ${talkNotes.length} (one FLAGGED and reported)`);

    // Replies, reactions and the report behind the flagged note.
    const replies = [
      { n: 31, noteId: DEMO(21), author: carol, nickname: 'SteadyFox17', avatar: 'fox', content: 'Freezing is so common. It is not laziness, it is the load being too big to hold at once.' },
      { n: 32, noteId: DEMO(21), author: bob, nickname: 'QuietOwl42', avatar: 'owl', content: 'Thank you. Reading that helped more than I expected.' },
      { n: 33, noteId: DEMO(23), author: bob, nickname: 'QuietOwl42', avatar: 'owl', content: 'Quiet is the right word for it. You are not the only one in that lunch hall.' },
    ];
    for (const r of replies) {
      await prisma.talkReply.upsert({
        where: { id: DEMO(r.n) },
        update: { content: r.content },
        create: {
          id: DEMO(r.n), noteId: r.noteId, userId: r.author.id,
          nickname: r.nickname, avatar: r.avatar, content: r.content,
        },
      });
    }

    const reactions = [
      { noteId: DEMO(21), userId: carol.id, type: 'SUPPORT' as const },
      { noteId: DEMO(21), userId: alice.id, type: 'METOO' as const },
      { noteId: DEMO(23), userId: alice.id, type: 'HUG' as const },
      { noteId: DEMO(23), userId: bob.id, type: 'SUPPORT' as const },
      { noteId: DEMO(25), userId: alice.id, type: 'SUPPORT' as const },
    ];
    for (const re of reactions) {
      await prisma.talkReaction.upsert({
        where: { noteId_userId_type: { noteId: re.noteId, userId: re.userId, type: re.type } },
        update: {},
        create: re,
      });
    }

    await prisma.talkReport.upsert({
      where: { id: DEMO(41) },
      update: {},
      create: {
        id: DEMO(41), noteId: DEMO(26), userId: carol.id,
        reason: 'Not appropriate for this room.',
      },
    });
    console.log(`✅ TalkMindly: ${replies.length} replies, ${reactions.length} reactions, 1 report`);

    // Contact requests, notifications and audit logs — the three admin tabs that
    // otherwise open on an empty table.
    const contacts = [
      { n: 51, name: 'Priya Menon', email: 'priya.menon@example.edu', subject: 'Campus partnership', message: 'We run student support services for 4,000 students and would like to understand how WellMindly reporting works.' },
      { n: 52, name: 'Rahul Iyer', email: 'rahul.iyer@example.com', subject: 'Counselor application', message: 'I am a licensed counselor with six years of student-facing experience and would like to join the panel.' },
    ];
    for (const c of contacts) {
      await prisma.contactRequest.upsert({
        where: { id: DEMO(c.n) },
        update: { message: c.message },
        create: { id: DEMO(c.n), name: c.name, email: c.email, subject: c.subject, message: c.message },
      });
    }

    const notifications = [
      { n: 61, userId: alice.id, type: 'SESSION_CONFIRMED', title: 'Session confirmed', message: 'Your session with Vinayak Katyayan is confirmed. You will get a reminder before it starts.', read: false },
      { n: 62, userId: alice.id, type: 'FEEDBACK_REQUEST', title: 'How was your session?', message: 'Your feedback stays private and helps us match students better.', read: true },
      { n: 63, userId: bob.id, type: 'SESSION_CANCELLED', title: 'Session cancelled', message: 'Your session with Kriti Sapra was cancelled. You can rebook any time.', read: false },
    ];
    for (const nt of notifications) {
      await prisma.notification.upsert({
        where: { id: DEMO(nt.n) },
        update: { read: nt.read },
        create: { id: DEMO(nt.n), userId: nt.userId, type: nt.type, title: nt.title, message: nt.message, read: nt.read },
      });
    }

    const auditLogs = [
      { n: 71, action: 'COUNSELOR_APPROVED', targetEntity: 'CounselorProfile', targetId: vinayak.id, details: { from: 'UNDER_REVIEW', to: 'ACTIVE' } },
      { n: 72, action: 'TALK_NOTE_FLAGGED', targetEntity: 'TalkNote', targetId: DEMO(26), details: { reason: 'Reported by a student' } },
      { n: 73, action: 'SESSION_CANCELLED', targetEntity: 'CounselorSession', targetId: DEMO(5), details: { by: 'STUDENT' } },
    ];
    for (const log of auditLogs) {
      await prisma.auditLog.upsert({
        where: { id: DEMO(log.n) },
        update: {},
        create: {
          id: DEMO(log.n), actorId: adminUser.id, action: log.action,
          targetEntity: log.targetEntity, targetId: log.targetId,
          ipAddress: '127.0.0.1', details: log.details,
        },
      });
    }
    console.log(`✅ Admin data: ${contacts.length} contact requests, ${notifications.length} notifications, ${auditLogs.length} audit logs`);

    // An open invitation and a counselor waiting on review, so the onboarding
    // chain (invite → profile → approve) can be demonstrated end to end without
    // touching one of the nine live counselor accounts.
    const inviteExpiry = new Date();
    inviteExpiry.setDate(inviteExpiry.getDate() + 7);
    await prisma.counselorInvitation.upsert({
      where: { email: 'newcoach@wellmindly.com' },
      update: { expiresAt: inviteExpiry, used: false },
      create: {
        email: 'newcoach@wellmindly.com',
        firstName: 'Nikhil',
        lastName: 'Rao',
        token: 'demo-invitation-token-newcoach',
        expiresAt: inviteExpiry,
        used: false,
      },
    });

    const pendingEmail = 'pendingcoach@wellmindly.com';
    let pendingUser = await prisma.user.findUnique({ where: { email: pendingEmail } });
    if (!pendingUser) {
      pendingUser = await prisma.user.create({
        data: {
          email: pendingEmail,
          passwordHash: await bcrypt.hash('Wellmindly@123', SALT_ROUNDS),
          firstName: 'Neha',
          lastName: 'Verma',
          role: 'COUNSELOR',
          timezone: 'UTC',
        },
      });
    }
    await prisma.counselorProfile.upsert({
      where: { userId: pendingUser.id },
      update: { status: 'UNDER_REVIEW' },
      create: {
        userId: pendingUser.id,
        credentials: 'M.A. Counselling Psychology (submitted for verification)',
        specializations: ['Anxiety', 'Academic Stress'],
        bio: 'Submitted a profile for review and is waiting on admin approval.',
        status: 'UNDER_REVIEW',
      },
    });
    console.log('✅ Onboarding chain: 1 open invitation, 1 counselor UNDER_REVIEW');
  }

  console.log('\n🎉 Seeding complete!');
}

main()
  .then(async () => {
    await pool.end();
    await prisma.$disconnect();
  })
  .catch(async (e) => {
    console.error(e);
    await pool.end();
    await prisma.$disconnect();
    process.exit(1);
  });
