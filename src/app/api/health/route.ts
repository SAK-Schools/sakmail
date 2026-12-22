import { db } from '@/lib/db';

/** Container health check: the app answers and can reach its database. */
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await db.$queryRaw`SELECT 1`;
    return Response.json({ status: 'ok', db: 'ok' });
  } catch (e) {
    return Response.json({ status: 'error', db: 'error', message: (e as Error).message }, { status: 503 });
  }
}
