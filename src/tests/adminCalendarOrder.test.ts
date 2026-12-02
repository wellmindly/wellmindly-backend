import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';
import { signToken } from '../lib/jwt';

const tag = `cord${Date.now()}${Math.floor(Math.random() * 1e6)}`.toLowerCase();
const userIds: string[] = [];
let profileId = '';

const adminToken = signToken({ sub: 'cord-admin', email: 'cord-admin@example.test', role: 'ADMIN', universityId: null });
const get = (url: string) => request(app).get(url).set('Authorization', `Bearer ${adminToken}`);
const hours = [8, 9, 10, 11];

beforeAll(async () => {
  const student = await prisma.user.create({
    data: { email: `${tag}-s@example.test`, firstName: 'Ord', lastName: 'Student', role: 'STUDENT' },
  });
  const coun = await prisma.user.create({
    data: { email: `${tag}-c@example.test`, firstName: 'Ord', lastName: 'Counselor', role: 'COUNSELOR' },
  });
  userIds.push(student.id, coun.id);
  const profile = await prisma.counselorProfile.create({
    data: { userId: coun.id, specializations: ['x'], credentials: 'c', status: 'ACTIVE' },
  });
  profileId = profile.id;
  // Insert out of order so the sort is not just insertion order.
  for (const h of [10, 8, 11, 9]) {
    await prisma.counselorSession.create({
      data: {
        counselorId: profileId,
        studentId: student.id,
        startTime: new Date(Date.UTC(2001, 0, 1, h)),
        endTime: new Date(Date.UTC(2001, 0, 1, h + 1)),
        status: 'COMPLETED',
        meetingLink: 'https://meet.jit.si/x',
      },
    });
  }
});

afterAll(async () => {
  await prisma.counselorSession.deleteMany({ where: { counselorId: profileId } });
  await prisma.counselorProfile.deleteMany({ where: { id: profileId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

const hoursOf = (body: any) => body.data.map((s: any) => new Date(s.startTime).getUTCHours());

describe.each(['calendar', 'sessions'])('GET /api/v1/admin/%s order', (path) => {
  const base = `/api/v1/admin/${path}?counselorId=`;

  it('defaults to oldest first', async () => {
    const res = await get(`${base}${profileId}`);
    expect(res.status).toBe(200);
    expect(hoursOf(res.body)).toEqual(hours);
  });

  it('order=asc matches the default', async () => {
    const res = await get(`${base}${profileId}&order=asc`);
    expect(hoursOf(res.body)).toEqual(hours);
  });

  it('order=desc returns newest first, with paging and an unchanged total', async () => {
    const all = await get(`${base}${profileId}&order=desc`);
    expect(hoursOf(all.body)).toEqual([...hours].reverse());
    expect(all.headers['x-total-count']).toBe('4');

    const page2 = await get(`${base}${profileId}&order=desc&limit=2&page=2`);
    expect(hoursOf(page2.body)).toEqual([9, 8]);
    expect(page2.headers['x-total-count']).toBe('4');
  });

  it('rejects an invalid order', async () => {
    const res = await get(`${base}${profileId}&order=sideways`);
    expect(res.status).toBe(400);
    expect(res.body.error?.code ?? res.body.code).toBe('INVALID_INPUT');
  });
});
