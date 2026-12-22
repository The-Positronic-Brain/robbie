import { describe, expect, it } from 'vitest';
import type { AddSpaceMemberBody } from '@robbie-brain/contracts';

describe('naming a new member', () => {
  it('takes a user id or a username, and the types refuse both and neither', () => {
    const bodies: AddSpaceMemberBody[] = [
      { user_id: '01930000-0000-7000-8000-00000000000a', role: 'reader' },
      { username: 'lucia', role: 'reader' },
      // @ts-expect-error both
      { user_id: '01930000-0000-7000-8000-00000000000a', username: 'lucia', role: 'reader' },
      // @ts-expect-error neither
      { role: 'reader' },
    ];
    expect(bodies).toHaveLength(4);
  });
});
