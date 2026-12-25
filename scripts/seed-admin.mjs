import { randomBytes, scryptSync } from 'node:crypto';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { getPrismaClient } from '@personal-schedule/database';

loadEnv({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

async function seedAccount({ email, name, password, role, studentId }) {
  const db = getPrismaClient();
  const normalizedEmail = email.trim().toLowerCase();
  const existing = await db.user.findUnique({ where: { email: normalizedEmail } });
  const passwordHash = hashPassword(password);
  if (existing) {
    const updated = await db.user.update({
      where: { id: existing.id },
      data: {
        role,
        status: 'ACTIVE',
        passwordHash: existing.passwordHash || passwordHash,
        contactEmail: existing.contactEmail || normalizedEmail,
        ...(studentId && !existing.studentId ? { studentId } : {}),
      },
    });
    console.log(`[seed-admin] Verified ${role} account: ${updated.email} (id=${updated.id})`);
    return updated;
  }
  const created = await db.user.create({
    data: {
      email: normalizedEmail,
      contactEmail: normalizedEmail,
      name,
      role,
      status: 'ACTIVE',
      passwordHash,
      studentId: studentId || null,
      automationMode: 'FULL_AUTO',
    },
  });
  console.log(`[seed-admin] Created ${role} account: ${created.email} (id=${created.id})`);
  return created;
}

async function main() {
  const db = getPrismaClient();
  try {
    await db.systemPolicy.upsert({
      where: { id: 'default' },
      update: {},
      create: { id: 'default' },
    });

    const isProd = process.env.NODE_ENV === 'production';
    const adminEmail = process.env.ADMIN_EMAIL || (isProd ? '' : 'admin@ued.udn.vn');
    const adminPassword = process.env.ADMIN_PASSWORD || (isProd ? '' : 'Admin@123456');

    if (!adminEmail || !adminPassword) {
      console.log('[seed-admin] Skipped: set ADMIN_EMAIL and ADMIN_PASSWORD in production.');
      return;
    }

    await seedAccount({
      email: adminEmail,
      name: process.env.ADMIN_NAME || 'Quản trị viên SchedUED',
      password: adminPassword,
      role: 'ADMIN',
      studentId: process.env.ADMIN_ID || 'ADMIN001',
    });

    if (!isProd && process.env.SEED_LECTURER !== 'false') {
      await seedAccount({
        email: process.env.LECTURER_EMAIL || 'lecturer@ued.udn.vn',
        name: process.env.LECTURER_NAME || 'Giảng viên Cố vấn UED',
        password: process.env.LECTURER_PASSWORD || 'Lecturer@123456',
        role: 'LECTURER',
        studentId: 'GV001',
      });
    }
  } finally {
    await db.$disconnect();
  }
}

main().catch((err) => {
  console.error('[seed-admin] Failed:', err?.message || err);
  process.exit(1);
});
