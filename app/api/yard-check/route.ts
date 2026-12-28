import { YARD_NAME } from '@/utils/constants';
import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb';
import YardCheck from '@/lib/models/YardCheck';
import { triggerYardCheckEvent } from '@/lib/pusher';
import { requireAuth } from '@/lib/auth';

// Allocate from the highest numeric suffix, not the lexicographically highest ID.
async function generateCheckId(): Promise<string> {
  const [latest]: { maxNum: number | null }[] = await YardCheck.aggregate([
    { $match: { id: /^YC[0-9]+$/ } },
    {
      $group: {
        _id: null,
        maxNum: {
          $max: {
            $convert: {
              input: { $substrCP: ['$id', 2, { $subtract: [{ $strLenCP: '$id' }, 2] }] },
              to: 'double',
              onError: null,
              onNull: null,
            },
          },
        },
      },
    },
  ]);

  const nextNum = (latest?.maxNum ?? 0) + 1;
  if (!Number.isSafeInteger(nextNum) || nextNum < 1) {
    throw new Error('Yard check ID exceeds the safe integer range.');
  }
  return `YC${String(nextNum).padStart(3, '0')}`;
}

function isDuplicateCheckId(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 11000) {
    return false;
  }
  const pattern = 'keyPattern' in error ? error.keyPattern : null;
  return (pattern !== null && typeof pattern === 'object' && 'id' in pattern) ||
    /\bindex:\s+id_1\b/.test(error.message);
}

// The existing unique id index arbitrates simultaneous inserts across instances.
// Retry only ID collisions; chassis/container conflicts still surface as HTTP 409.
async function createYardCheck(record: Record<string, unknown>) {
  const maxAttempts = 32;
  for (let attempt = 0; ; attempt++) {
    const id = await generateCheckId();
    try {
      return await YardCheck.create({ ...record, id });
    } catch (error) {
      if (!isDuplicateCheckId(error) || attempt + 1 >= maxAttempts) {
        throw error;
      }
      // Jitter avoids repeatedly colliding with another request after a retry.
      await new Promise<void>((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 25)));
    }
  }
}

// GET /api/yard-check
export async function GET(request: NextRequest) {
  try {
    await connectDB();
    const { searchParams } = new URL(request.url);

    const query: Record<string, unknown> = {};

    const type = searchParams.get('type');
    const yardStatus = searchParams.get('yard_status');
    const inspectionStatus = searchParams.get('inspection_status');
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    const search = searchParams.get('search');

    if (type) query.type = type;
    if (yardStatus) query.yard_status = yardStatus;
    if (inspectionStatus) query.inspection_status = inspectionStatus;

    if (startDate || endDate) {
      const dateFilter: Record<string, Date> = {};
      if (startDate) dateFilter.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        dateFilter.$lte = end;
      }
      query.checked_at = dateFilter;
    }

    if (search) {
      query.$or = [
        { container_no: { $regex: search, $options: 'i' } },
        { chassis_plate: { $regex: search, $options: 'i' } },
      ];
    }

    const checks = await YardCheck.find(query).sort({ checked_at: -1 });
    return NextResponse.json({ success: true, data: checks });
  } catch (error) {
    console.error('GET /api/yard-check error:', error);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}

// POST /api/yard-check (always creates a new record — each yard visit is a new event)
export async function POST(request: NextRequest) {
  try {
    const session = await requireAuth(request);
    if (session instanceof NextResponse) return session;

    await connectDB();
    const body = await request.json();

    if (!body.type || !body.chassis_plate) {
      return NextResponse.json(
        { success: false, error: 'Missing required fields: type, chassis_plate' },
        { status: 400 }
      );
    }

    if ((body.type === 'empty' || body.type === 'laden') && (!body.container_no || !body.size)) {
      return NextResponse.json(
        { success: false, error: 'container_no and size are required for empty/laden' },
        { status: 400 }
      );
    }

    const now = new Date();
    const isEmpty = body.type === 'empty';

    const check = await createYardCheck({
      type: body.type,
      container_no: body.type === 'chassis' ? null : body.container_no.toUpperCase(),
      size: body.type === 'chassis' ? null : body.size,
      chassis_plate: body.chassis_plate.toUpperCase(),
      seal_no: body.type === 'laden' ? (body.seal_no || undefined) : undefined,
      yard: body.yard || YARD_NAME,
      yard_status: 'in',
      inspection_status: isEmpty ? 'pending' : null,
      checklist: isEmpty ? [1, 2, 3, 4, 5].map((item) => ({ item, result: null })) : undefined,
      remark: body.remark || undefined,
      checked_at: now,
      checked_by: body.checked_by || 'CHK001',
      history: [{ action: 'create', at: now }],
    });

    await triggerYardCheckEvent(check.id);
    return NextResponse.json({ success: true, data: check }, { status: 201 });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 11000) {
      const pattern = 'keyPattern' in error ? error.keyPattern : null;
      const duplicatePlate = (pattern && typeof pattern === 'object' && 'chassis_plate' in pattern) ||
        error.message.includes('unique_in_yard_chassis');
      const duplicateContainer = (pattern && typeof pattern === 'object' && 'container_no' in pattern) ||
        error.message.includes('unique_in_yard_container');
      if (duplicatePlate || duplicateContainer) {
        return NextResponse.json({
          success: false,
          code: duplicatePlate ? 'YARD_CHASSIS_ALREADY_IN' : 'YARD_CONTAINER_ALREADY_IN',
          error: duplicatePlate ? 'Chassis plate is already in the yard.' : 'Container is already in the yard.',
        }, { status: 409 });
      }
    }
    console.error('POST /api/yard-check error:', error);
    return NextResponse.json({ success: false, error: 'Unable to create yard record.' }, { status: 500 });
  }
}

// PUT /api/yard-check (update by id: checklist progress, mark OUT, or remark)
export async function PUT(request: NextRequest) {
  try {
    const session = await requireAuth(request);
    if (session instanceof NextResponse) return session;

    await connectDB();
    const body = await request.json();

    if (!body.id) {
      return NextResponse.json(
        { success: false, error: 'Missing required field: id' },
        { status: 400 }
      );
    }

    const check = await YardCheck.findOne({ id: body.id });
    if (!check) {
      return NextResponse.json(
        { success: false, error: 'Record not found' },
        { status: 404 }
      );
    }

    if (!check.history) check.history = [];

    // Edit record fields (fix typos, etc.)
    const editableFields = ['container_no', 'size', 'chassis_plate', 'seal_no'] as const;
    const edits: string[] = [];
    for (const field of editableFields) {
      if (body[field] === undefined) continue;
      const nextValue = typeof body[field] === 'string' ? body[field].toUpperCase() : body[field];
      if (check[field] !== nextValue) {
        edits.push(field);
        check[field] = nextValue;
      }
    }
    if (edits.length > 0) {
      check.history.push({ action: 'update', at: new Date(), changes: `edited: ${edits.join(', ')}` });
    }

    // Update checklist progress (inspection)
    if (body.checklist) {
      check.checklist = body.checklist;
      const allPass = (body.checklist as { result: string | null }[]).every((c) => c.result === 'pass');
      check.inspection_status = allPass ? 'passed' : 'pending';
      if (body.ng_detail !== undefined) check.ng_detail = body.ng_detail;
      check.history.push({ action: 'inspect', at: new Date(), changes: `inspection -> ${check.inspection_status}` });
    }

    // Mark OUT
    if (body.yard_status === 'out' && check.yard_status !== 'out') {
      check.yard_status = 'out';
      check.history.push({ action: 'out', at: new Date(), changes: 'in -> out' });
    }

    if (body.remark !== undefined) check.remark = body.remark;

    check.updated_at = new Date();
    await check.save();

    await triggerYardCheckEvent(check.id);
    return NextResponse.json({ success: true, data: check });
  } catch (error) {
    console.error('PUT /api/yard-check error:', error);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 400 }
    );
  }
}

// DELETE /api/yard-check
export async function DELETE(request: NextRequest) {
  try {
    const session = await requireAuth(request);
    if (session instanceof NextResponse) return session;

    await connectDB();
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json(
        { success: false, error: 'Missing required param: id' },
        { status: 400 }
      );
    }

    const result = await YardCheck.findOneAndDelete({ id });
    if (!result) {
      return NextResponse.json(
        { success: false, error: 'Record not found' },
        { status: 404 }
      );
    }

    await triggerYardCheckEvent(id);
    return NextResponse.json({ success: true, message: `Deleted ${id}` });
  } catch (error) {
    console.error('DELETE /api/yard-check error:', error);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
