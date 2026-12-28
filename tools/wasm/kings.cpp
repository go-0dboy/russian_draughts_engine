// Freestanding wasm32. Each ray excludes its origin.
using U = unsigned;
static U ray[32][4], moves[512], count;
static inline U bit(U s) { return 1u << s; }
static inline U first(U mask, U d) {
    return d < 2 ? 31u - __builtin_clz(mask) : __builtin_ctz(mask);
}
extern "C" U* init() {
    for (int s=0; s<32; ++s) for (int d=0; d<4; ++d) {
        int r=s/4, c=2*(s%4)+1-r%2;
        while (true) {
            r+=d<2?-1:1;
            c+=d%2?1:-1;
            if (r<0 || r>7 || c<0 || c>7) break;
            ray[s][d] |= bit(r*4+c/2);
        }
    }
    return moves;
}
static inline void emit(U from, U to, U mask) {
    if (count>=256) __builtin_trap();
    moves[count]=from|(to<<5)|(mask?1024:0);
    moves[256+count++]=mask;
}
static inline U emptyRay(U s, U d, U occupied) {
    U line=ray[s][d], blocked=line&occupied;
    return blocked ? line & ~ray[first(blocked,d)][d] & ~occupied : line;
}
// The starting square is vacant. Captured pieces remain blockers until
// the end of the move, but no longer belong to the capturable set.
static bool captures(U from, U s, U occupied, U enemy, U mask) {
    bool found=false;
    for (U d=0; d<4; ++d) {
        U blockers=ray[s][d]&occupied;
        if (!blockers) continue;
        U e=first(blockers,d);
        if (!(bit(e)&enemy)) continue;
        U land=emptyRay(e,d,occupied);
        if (!land) continue;
        found=true;
        U next=mask|bit(e);
        bool extended=false;
        if (enemy!=bit(e)) {
            for (U x=land; x; x&=x-1)
                extended |= captures(from,__builtin_ctz(x),occupied,enemy^bit(e),next);
        }
        // Only terminal landings if none beyond this victim continue.
        if (!extended) for (U x=land; x; x&=x-1) emit(from,__builtin_ctz(x),next);
    }
    return found;
}
extern "C" U generate(U own, U enemy) {
    count=0;
    U occupied=own|enemy;
    for (U x=own; x; x&=x-1) {
        U s=__builtin_ctz(x);
        captures(s,s,occupied^bit(s),enemy,0);
    }
    if (!count) for (U x=own; x; x&=x-1) {
        U s=__builtin_ctz(x), quiet=0;
        for (U d=0; d<4; ++d) quiet|=emptyRay(s,d,occupied);
        for (U y=quiet; y; y&=y-1) emit(s,__builtin_ctz(y),0);
    }
    return count;
}
