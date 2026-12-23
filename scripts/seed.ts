import { Role } from '../src/generated/prisma/enums.js';
import { hashPassword } from '../src/lib/password.js';
import { prisma } from '../src/lib/prisma.js';

const DEMO_PASSWORD = 'Demo12345';

async function main(): Promise<void> {
  const passwordHash = await hashPassword(DEMO_PASSWORD);

  const users = [
    { email: 'admin@tomato.test', name: 'Demo Admin', role: Role.ADMIN },
    { email: 'customer@tomato.test', name: 'Demo Customer', role: Role.CUSTOMER },
    { email: 'restaurant@tomato.test', name: 'Demo Restaurant', role: Role.RESTAURANT },
    { email: 'rider@tomato.test', name: 'Demo Rider', role: Role.RIDER },
  ];

  for (const u of users) {
    const user = await prisma.user.upsert({
      where: { email: u.email },
      update: {},
      create: { ...u, passwordHash },
    });

    if (u.role === Role.CUSTOMER) {
      await prisma.customer.upsert({ where: { userId: user.id }, update: {}, create: { userId: user.id } });
    } else if (u.role === Role.RESTAURANT) {
      await prisma.restaurant.upsert({
        where: { userId: user.id },
        update: {},
        create: { userId: user.id, lat: 23.36, lng: 85.33 },
      });
    } else if (u.role === Role.RIDER) {
      await prisma.rider.upsert({
        where: { userId: user.id },
        update: {},
        create: { userId: user.id, capacity: 2 },
      });
    }
  }

  console.log(`Seeded demo users. Password for all: ${DEMO_PASSWORD}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());