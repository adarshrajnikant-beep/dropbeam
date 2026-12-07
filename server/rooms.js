export const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;

export function isValidRoomCode(roomCode) {
  return typeof roomCode === 'string' && ROOM_CODE_PATTERN.test(roomCode);
}

export class RoomManager {
  #rooms = new Map();
  #peerRooms = new Map();

  create(roomCode, peer) {
    if (!isValidRoomCode(roomCode)) {
      return { ok: false, code: 'MALFORMED_ROOM_CODE' };
    }
    if (this.#peerRooms.has(peer)) {
      return { ok: false, code: 'ALREADY_IN_ROOM' };
    }
    if (this.#rooms.has(roomCode)) {
      return { ok: false, code: 'ROOM_EXISTS' };
    }

    this.#rooms.set(roomCode, [peer]);
    this.#peerRooms.set(peer, roomCode);
    return { ok: true, roomCode };
  }

  join(roomCode, peer) {
    if (!isValidRoomCode(roomCode)) {
      return { ok: false, code: 'MALFORMED_ROOM_CODE' };
    }
    if (this.#peerRooms.has(peer)) {
      return { ok: false, code: 'ALREADY_IN_ROOM' };
    }

    const room = this.#rooms.get(roomCode);
    if (!room) {
      return { ok: false, code: 'ROOM_NOT_FOUND' };
    }
    if (room.length >= 2) {
      return { ok: false, code: 'ROOM_FULL' };
    }
    room.push(peer);
    this.#peerRooms.set(peer, roomCode);
    return { ok: true, roomCode };
  }

  getPeer(peer) {
    const roomCode = this.#peerRooms.get(peer);
    if (!roomCode) return undefined;
    const room = this.#rooms.get(roomCode);
    return room?.find((member) => member !== peer);
  }

  getRoomCode(peer) {
    return this.#peerRooms.get(peer);
  }

  hasRoom(roomCode) {
    return this.#rooms.has(roomCode);
  }

  remove(peer) {
    const roomCode = this.#peerRooms.get(peer);
    if (!roomCode) return undefined;

    const room = this.#rooms.get(roomCode);
    this.#peerRooms.delete(peer);
    if (!room) return { roomCode, peer: undefined };

    const remaining = room.filter((member) => member !== peer);
    for (const member of remaining) this.#peerRooms.delete(member);
    this.#rooms.delete(roomCode);

    return { roomCode, peer: remaining[0] };
  }
}
