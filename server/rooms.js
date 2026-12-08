import { randomUUID } from 'node:crypto';

export const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;

export function isValidRoomCode(roomCode) {
  return typeof roomCode === 'string' && ROOM_CODE_PATTERN.test(roomCode);
}

export class RoomManager {
  #rooms = new Map();
  #peerRooms = new Map();
  #sessions = new Map();

  create(roomCode, peer, pin) {
    if (!isValidRoomCode(roomCode)) return { ok: false, code: 'MALFORMED_ROOM_CODE' };
    if (this.#peerRooms.has(peer)) return { ok: false, code: 'ALREADY_IN_ROOM' };
    if (this.#rooms.has(roomCode)) return { ok: false, code: 'ROOM_EXISTS' };

    if (pin !== undefined && !/^\d{4}$/.test(pin)) return { ok: false, code: 'INVALID_ROOM_PIN' };
    const slot = this.#newSlot(peer, 'creator', roomCode);
    this.#rooms.set(roomCode, { slots: [slot], pin });
    this.#peerRooms.set(peer, roomCode);
    return { ok: true, roomCode, sessionToken: slot.token };
  }

  join(roomCode, peer, pin) {
    if (!isValidRoomCode(roomCode)) return { ok: false, code: 'MALFORMED_ROOM_CODE' };
    if (this.#peerRooms.has(peer)) return { ok: false, code: 'ALREADY_IN_ROOM' };

    const room = this.#rooms.get(roomCode);
    if (!room) return { ok: false, code: 'ROOM_NOT_FOUND' };
    if (room.pin !== undefined && room.pin !== pin) return { ok: false, code: 'INCORRECT_ROOM_PIN' };
    if (room.slots.length >= 2) return { ok: false, code: 'ROOM_FULL' };
    const slot = this.#newSlot(peer, 'joiner', roomCode);
    room.slots.push(slot);
    this.#peerRooms.set(peer, roomCode);
    return { ok: true, roomCode, sessionToken: slot.token };
  }

  resume(sessionToken, peer) {
    if (typeof sessionToken !== 'string' || !sessionToken) return { ok: false, code: 'INVALID_SESSION' };
    if (this.#peerRooms.has(peer)) return { ok: false, code: 'ALREADY_IN_ROOM' };
    const session = this.#sessions.get(sessionToken);
    if (!session) return { ok: false, code: 'SESSION_EXPIRED' };
    if (session.slot.peer) return { ok: false, code: 'SESSION_IN_USE' };
    session.slot.peer = peer;
    this.#peerRooms.set(peer, session.roomCode);
    return {
      ok: true,
      roomCode: session.roomCode,
      sessionToken,
      role: session.slot.role,
      peer: this.getPeer(peer),
    };
  }

  getPeer(peer) {
    const roomCode = this.#peerRooms.get(peer);
    if (!roomCode) return undefined;
    const room = this.#rooms.get(roomCode);
    return room?.slots.find((slot) => slot.peer && slot.peer !== peer)?.peer;
  }

  getRoomCode(peer) {
    return this.#peerRooms.get(peer);
  }

  hasRoom(roomCode) {
    return this.#rooms.has(roomCode);
  }

  disconnect(peer) {
    const roomCode = this.#peerRooms.get(peer);
    if (!roomCode) return undefined;
    const slot = this.#rooms.get(roomCode)?.slots.find((item) => item.peer === peer);
    if (!slot) return undefined;
    const remaining = this.getPeer(peer);
    slot.peer = undefined;
    this.#peerRooms.delete(peer);
    return { roomCode, peer: remaining };
  }

  remove(peer) {
    const roomCode = this.#peerRooms.get(peer);
    if (!roomCode) return undefined;
    const slot = this.#rooms.get(roomCode)?.slots.find((item) => item.peer === peer);
    return slot ? this.removeSession(slot.token) : undefined;
  }

  removeSession(sessionToken) {
    const session = this.#sessions.get(sessionToken);
    if (!session) return undefined;
    const { slot, roomCode } = session;
    const room = this.#rooms.get(roomCode);
    if (!room) return undefined;
    const remainingPeer = room.slots.find((item) => item.peer && item !== slot)?.peer;
    for (const member of room.slots) {
      if (member.peer) this.#peerRooms.delete(member.peer);
      this.#sessions.delete(member.token);
    }
    this.#rooms.delete(roomCode);
    return { roomCode, peer: remainingPeer };
  }

  #newSlot(peer, role, roomCode) {
    const slot = { token: randomUUID(), peer, role };
    this.#sessions.set(slot.token, { slot, roomCode });
    return slot;
  }
}
