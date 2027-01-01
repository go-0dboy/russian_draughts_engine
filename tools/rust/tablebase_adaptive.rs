//! Canonical-side retrograde calculation with interchangeable RAM and disk snapshots.
use russian_draughts_classic::{
    apply_move, generate_moves, Move, Position, Side, DEFAULT_MOVE_BUFFER_CAPACITY,
};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

const INVALID: u16 = 0;
const DRAW: u16 = 1;
const UNKNOWN: u16 = 2;
const LOSS: u16 = 3;
const WIN: u16 = 4;
const TERMINAL: u16 = 5;
const DENSE_HEADER: usize = 64;
const SNAP_HEADER: usize = 80;
const MAGIC: &[u8; 8] = b"RDTBC002";
const PAGE: usize = 64 * 1024;
const MIB: usize = 1024 * 1024;

const fn binomial() -> [[usize; 32]; 33] {
    let mut c = [[0; 32]; 33];
    let mut n = 0;
    while n <= 32 {
        c[n][0] = 1;
        let mut k = 1;
        while k <= n && k < 32 {
            c[n][k] = c[n - 1][k - 1] + c[n - 1][k];
            k += 1;
        }
        n += 1;
    }
    c
}
const C: [[usize; 32]; 33] = binomial();

fn canonical_slots(pieces: usize) -> usize {
    C[32][pieces] << (2 * pieces)
}

fn flip_rows(board: u32) -> u32 {
    let bytes = board.swap_bytes();
    (bytes.rotate_left(4) & 0xf0f0f0f0) | (bytes.rotate_right(4) & 0x0f0f0f0f)
}

fn encode(pos: Position, pieces: usize, canonical: bool) -> usize {
    let mut white = flip_rows(pos.white);
    let mut kings = flip_rows(pos.kings);
    let mut occupied = flip_rows(pos.occupied());
    let black = pos.side_to_move == Side::Black;
    if canonical && black {
        white = (occupied ^ white).reverse_bits();
        kings = kings.reverse_bits();
        occupied = occupied.reverse_bits();
    }
    let mut previous = 0;
    let mut rank = 0;
    let mut assignment = 0;
    for i in 0..pieces {
        let square = occupied.trailing_zeros() as usize;
        let bit = 1 << square;
        occupied &= occupied - 1;
        rank += C[32 - previous][pieces - i] - C[32 - square][pieces - i];
        previous = square + 1;
        let digit = 2 * usize::from(white & bit == 0) + usize::from(kings & bit != 0);
        assignment |= digit << (2 * i);
    }
    let slot = (rank << (2 * pieces)) + assignment;
    if canonical {
        slot
    } else {
        2 * slot + usize::from(black)
    }
}

struct Decoder {
    pieces: usize,
    rank: usize,
    squares: [u8; 11],
}

impl Decoder {
    fn new(pieces: usize) -> Self {
        Self {
            pieces,
            rank: usize::MAX,
            squares: [0; 11],
        }
    }

    fn position(&mut self, slot: usize) -> Option<Position> {
        let rank = slot >> (2 * self.pieces);
        if rank != self.rank {
            let mut rest = rank;
            let mut square = 0;
            for i in 0..self.pieces {
                loop {
                    let block = C[31 - square][self.pieces - 1 - i];
                    if rest < block {
                        break;
                    }
                    rest -= block;
                    square += 1;
                }
                self.squares[i] = square as u8;
                square += 1;
            }
            self.rank = rank;
        }
        let mut assignment = slot;
        let (mut white, mut black, mut kings) = (0, 0, 0);
        for &sq in &self.squares[..self.pieces] {
            let digit = assignment & 3;
            assignment >>= 2;
            if (digit == 0 && sq < 4) || (digit == 2 && sq >= 28) {
                return None;
            }
            let bit = 1 << (sq ^ 28);
            if digit < 2 {
                white |= bit;
            } else {
                black |= bit;
            }
            if digit & 1 != 0 {
                kings |= bit;
            }
        }
        Some(Position {
            white,
            black,
            kings,
            side_to_move: Side::White,
        })
    }
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn win(value: u16) -> bool {
    value == WIN || value >= TERMINAL && (value - TERMINAL) % 2 == 1
}

fn loss(value: u16) -> bool {
    value == LOSS || value >= TERMINAL && (value - TERMINAL) % 2 == 0
}

fn dense_record(bytes: &[u8]) -> io::Result<u16> {
    let distance = u16::from_le_bytes([bytes[1], bytes[2]]);
    match bytes[0] {
        0 if distance == 0 => Ok(INVALID),
        3 if distance == 0 => Ok(DRAW),
        2 | 4 if distance % 2 == u16::from(bytes[0] == 4) => distance
            .checked_add(TERMINAL)
            .ok_or_else(|| invalid("DTM outside adaptive format")),
        _ => Err(invalid("Invalid dependency record")),
    }
}

fn allocate(count: usize) -> io::Result<Vec<u16>> {
    let mut data = Vec::new();
    data.try_reserve_exact(count)
        .map_err(|_| invalid("Cannot allocate working array"))?;
    data.resize(count, INVALID);
    Ok(data)
}

struct Disk {
    path: PathBuf,
    offset: u64,
    width: usize,
    slots: usize,
}

impl Disk {
    fn snapshot(path: &Path, slots: usize) -> Self {
        Self {
            path: path.into(),
            offset: SNAP_HEADER as u64,
            width: 2,
            slots,
        }
    }

    fn lower(path: PathBuf, pieces: usize) -> io::Result<Self> {
        let slots = canonical_slots(pieces) * 2;
        let mut file = File::open(&path)?;
        let mut header = [0; DENSE_HEADER];
        file.read_exact(&mut header)?;
        let word = |n| u32::from_le_bytes(header[n..n + 4].try_into().unwrap());
        let size = DENSE_HEADER as u64 + slots as u64 * 3;
        if file.metadata()?.len() != size
            || &header[..8] != b"JSTBD201"
            || word(8) != 2
            || word(12) != pieces as u32
            || word(16) != 3
            || word(20) != 30
            || word(40) != 1
            || word(44) != 2
            || u64::from_le_bytes(header[24..32].try_into().unwrap()) != slots as u64
        {
            return Err(invalid(format!(
                "Incompatible lower shard {}",
                path.display()
            )));
        }
        Ok(Self {
            path,
            offset: DENSE_HEADER as u64,
            width: 3,
            slots,
        })
    }

    fn load(&self) -> io::Result<Vec<u16>> {
        let canonical = self.width == 2;
        let count = if canonical {
            self.slots
        } else {
            self.slots / 2
        };
        let mut values = allocate(count)?;
        let mut input = BufReader::with_capacity(PAGE, File::open(&self.path)?);
        input.seek(SeekFrom::Start(self.offset))?;
        for value in &mut values {
            if canonical {
                let mut bytes = [0; 2];
                input.read_exact(&mut bytes)?;
                *value = u16::from_le_bytes(bytes);
            } else {
                let mut bytes = [0; 6];
                input.read_exact(&mut bytes)?;
                *value = dense_record(&bytes[..3])?;
            }
        }
        Ok(values)
    }
}

enum Store {
    Memory(Vec<u16>),
    Disk(Disk),
}

impl Store {
    fn reader(&self, cache_bytes: usize) -> io::Result<Reader<'_>> {
        match self {
            Self::Memory(data) => Ok(Reader::Memory(data)),
            Self::Disk(disk) => Ok(Reader::Disk(Cache::new(disk, cache_bytes)?)),
        }
    }
}

enum Reader<'a> {
    Memory(&'a [u16]),
    Disk(Cache<'a>),
}

impl Reader<'_> {
    fn child(&mut self, child: Position, pieces: usize) -> io::Result<u16> {
        let slot = encode(
            child,
            pieces,
            !matches!(self, Self::Disk(cache) if cache.disk.width == 3),
        );
        self.get(slot)
    }

    fn get(&mut self, slot: usize) -> io::Result<u16> {
        match self {
            Self::Memory(data) => Ok(data[slot]),
            Self::Disk(cache) => cache.get(slot),
        }
    }
}

struct Cache<'a> {
    disk: &'a Disk,
    file: File,
    records_per_page: usize,
    tags: Vec<usize>,
    pages: Vec<u8>,
}

impl<'a> Cache<'a> {
    fn new(disk: &'a Disk, budget: usize) -> io::Result<Self> {
        let records_per_page = PAGE / disk.width;
        let pages = (budget / PAGE)
            .max(1)
            .min((disk.slots - 1) / records_per_page + 1);
        Ok(Self {
            disk,
            file: File::open(&disk.path)?,
            records_per_page,
            tags: vec![usize::MAX; pages],
            pages: vec![0; pages * PAGE],
        })
    }

    fn get(&mut self, slot: usize) -> io::Result<u16> {
        let page = slot / self.records_per_page;
        let line = page % self.tags.len();
        let start = line * PAGE;
        if self.tags[line] != page {
            let first = page * self.records_per_page;
            let count = self.records_per_page.min(self.disk.slots - first) * self.disk.width;
            self.file.seek(SeekFrom::Start(
                self.disk.offset + first as u64 * self.disk.width as u64,
            ))?;
            self.file
                .read_exact(&mut self.pages[start..start + count])?;
            self.tags[line] = page;
        }
        let offset = start + slot % self.records_per_page * self.disk.width;
        if self.disk.width == 2 {
            Ok(u16::from_le_bytes([
                self.pages[offset],
                self.pages[offset + 1],
            ]))
        } else {
            dense_record(&self.pages[offset..offset + 3])
        }
    }
}

struct Solver {
    pieces: usize,
    workers: usize,
    per_cache: usize,
    lower: Vec<Store>,
}

impl Solver {
    fn range(
        &self,
        start: usize,
        end: usize,
        state: Option<&Store>,
        phase: u32,
        mut emit: impl FnMut(u16) -> io::Result<()>,
    ) -> io::Result<usize> {
        let mut index = Decoder::new(self.pieces);
        let mut moves = [Move::EMPTY; DEFAULT_MOVE_BUFFER_CAPACITY];
        let mut readers = self
            .lower
            .iter()
            .map(|s| s.reader(self.per_cache))
            .collect::<io::Result<Vec<_>>>()?;
        let mut current = state.map(|s| s.reader(self.per_cache)).transpose()?;
        let mut sequential = match state {
            Some(Store::Disk(disk)) => {
                let mut file = File::open(&disk.path)?;
                file.seek(SeekFrom::Start(disk.offset + start as u64 * 2))?;
                Some(BufReader::with_capacity(PAGE, file))
            }
            _ => None,
        };
        let mut changed = 0;
        let mut next_progress = Instant::now() + Duration::from_secs(15);
        for slot in start..end {
            if start == 0 && slot & 0xffff == 0 && Instant::now() >= next_progress {
                println!("pass scan | first worker {slot}/{end} slots");
                next_progress = Instant::now() + Duration::from_secs(15);
            }
            let mut old = INVALID;
            if let Some(reader) = current.as_mut() {
                if let Some(input) = sequential.as_mut() {
                    let mut bytes = [0; 2];
                    input.read_exact(&mut bytes)?;
                    old = u16::from_le_bytes(bytes);
                } else {
                    old = reader.get(slot)?;
                }
            }
            let value = match phase {
                0 => match index.position(slot) {
                    Some(pos) if generate_moves(pos, &mut moves) == 0 => TERMINAL,
                    Some(_) => UNKNOWN,
                    None => INVALID,
                },
                1 if old == UNKNOWN => {
                    let pos = index
                        .position(slot)
                        .ok_or_else(|| invalid("Invalid active position"))?;
                    let mut outcome = LOSS;
                    let n = generate_moves(pos, &mut moves);
                    for &mv in &moves[..n] {
                        let child = apply_move(pos, mv);
                        let value =
                            lookup(child, self.pieces, current.as_mut().unwrap(), &mut readers)?;
                        if loss(value) {
                            outcome = WIN;
                            break;
                        }
                        if !win(value) {
                            outcome = UNKNOWN;
                        }
                    }
                    outcome
                }
                2 if old == UNKNOWN => DRAW,
                3 if old >= LOSS && old != TERMINAL => {
                    let pos = index
                        .position(slot)
                        .ok_or_else(|| invalid("Invalid active position"))?;
                    let winning = win(old);
                    let mut distance = if winning { u16::MAX } else { 0 };
                    let n = generate_moves(pos, &mut moves);
                    for &mv in &moves[..n] {
                        let child = apply_move(pos, mv);
                        let value =
                            lookup(child, self.pieces, current.as_mut().unwrap(), &mut readers)?;
                        if winning && loss(value) && value >= TERMINAL {
                            distance = distance.min(value - TERMINAL + 1);
                        } else if !winning {
                            if !win(value) || value < TERMINAL {
                                distance = u16::MAX;
                                break;
                            }
                            distance = distance.max(value - TERMINAL + 1);
                        }
                    }
                    if distance == u16::MAX {
                        old
                    } else {
                        let value = TERMINAL
                            .checked_add(distance)
                            .ok_or_else(|| invalid("DTM exceeds adaptive u16 capacity"))?;
                        if old < TERMINAL {
                            value
                        } else {
                            old.min(value)
                        }
                    }
                }
                _ => old,
            };
            changed += usize::from(value != old);
            emit(value)?;
        }
        Ok(changed)
    }

    fn memory_pass(
        &self,
        previous: Option<&Store>,
        output: &mut [u16],
        phase: u32,
    ) -> io::Result<usize> {
        let chunk = (output.len() + self.workers - 1) / self.workers;
        thread::scope(|scope| {
            let handles = output
                .chunks_mut(chunk)
                .enumerate()
                .map(|(i, part)| {
                    scope.spawn(move || {
                        let mut next = part.iter_mut();
                        self.range(
                            i * chunk,
                            i * chunk + next.len(),
                            previous,
                            phase,
                            |value| {
                                *next.next().unwrap() = value;
                                Ok(())
                            },
                        )
                    })
                })
                .collect::<Vec<_>>();
            join(handles)
        })
    }

    fn disk_pass(
        &self,
        previous: Option<&Store>,
        output: &Path,
        count: usize,
        phase: u32,
    ) -> io::Result<usize> {
        let chunk = (count + self.workers - 1) / self.workers;
        thread::scope(|scope| {
            let handles = (0..count)
                .step_by(chunk)
                .map(|start| {
                    scope.spawn(move || {
                        let mut file = OpenOptions::new().write(true).open(output)?;
                        file.seek(SeekFrom::Start(SNAP_HEADER as u64 + start as u64 * 2))?;
                        let mut writer = BufWriter::with_capacity(PAGE, file);
                        let changed = self.range(
                            start,
                            (start + chunk).min(count),
                            previous,
                            phase,
                            |value| writer.write_all(&value.to_le_bytes()),
                        )?;
                        writer.flush()?;
                        Ok(changed)
                    })
                })
                .collect::<Vec<_>>();
            join(handles)
        })
    }
}

fn join(handles: Vec<thread::ScopedJoinHandle<'_, io::Result<usize>>>) -> io::Result<usize> {
    let mut result = Ok(0);
    for handle in handles {
        let count = handle
            .join()
            .map_err(|_| invalid("Tablebase worker panicked"))
            .and_then(|v| v);
        result = result.and_then(|sum| count.map(|n| sum + n));
    }
    result
}

fn lookup(
    child: Position,
    level: usize,
    current: &mut Reader<'_>,
    lower: &mut [Reader<'_>],
) -> io::Result<u16> {
    let pieces = child.occupied().count_ones() as usize;
    if pieces == 0 {
        return Ok(TERMINAL);
    }
    let value = if pieces == level {
        current.child(child, pieces)?
    } else {
        lower[pieces - 1].child(child, pieces)?
    };
    if value == INVALID {
        return Err(invalid("Move reaches an invalid slot"));
    }
    Ok(value)
}

#[derive(Clone, Copy)]
struct Progress {
    phase: u32,
    pass: u32,
}

fn save_header(file: &mut File, p: Progress, identity: &[u8; 64]) -> io::Result<()> {
    let mut header = [0; SNAP_HEADER];
    header[..8].copy_from_slice(MAGIC);
    header[8..12].copy_from_slice(&p.phase.to_le_bytes());
    header[12..16].copy_from_slice(&p.pass.to_le_bytes());
    header[16..].copy_from_slice(identity);
    file.rewind()?;
    file.write_all(&header)
}

fn read_header(file: &Path, count: usize, identity: &[u8; 64]) -> io::Result<Progress> {
    let mut file = File::open(file)?;
    let mut header = [0; SNAP_HEADER];
    file.read_exact(&mut header)?;
    let phase = u32::from_le_bytes(header[8..12].try_into().unwrap());
    if &header[..8] != MAGIC
        || ![1, 2, 3, 4].contains(&phase)
        || &header[16..] != identity
        || file.metadata()?.len() != SNAP_HEADER as u64 + count as u64 * 2
    {
        return Err(invalid("Incompatible adaptive checkpoint"));
    }
    Ok(Progress {
        phase,
        pass: u32::from_le_bytes(header[12..16].try_into().unwrap()),
    })
}

fn publish(file: File, pending: &Path, final_file: &Path) -> io::Result<()> {
    file.sync_all()?;
    drop(file);
    fs::rename(pending, final_file)?;
    #[cfg(unix)]
    File::open(final_file.parent().unwrap_or_else(|| Path::new(".")))?.sync_all()?;
    Ok(())
}

fn advance(
    solver: &Solver,
    old: Option<&Store>,
    scratch: &mut Vec<u16>,
    memory: bool,
    count: usize,
    next_path: &Path,
    phase: u32,
) -> io::Result<(usize, Option<File>)> {
    let changed = if memory {
        if scratch.is_empty() {
            *scratch = allocate(count)?;
        }
        solver.memory_pass(old, scratch, phase)?
    } else {
        let file = File::create(next_path)?;
        file.set_len(SNAP_HEADER as u64 + count as u64 * 2)?;
        let changed = solver.disk_pass(old, next_path, count, phase)?;
        return Ok((changed, Some(file)));
    };
    Ok((changed, None))
}

fn write_snapshot(path: &Path, values: &[u16]) -> io::Result<File> {
    let mut file = File::create(path)?;
    file.seek(SeekFrom::Start(SNAP_HEADER as u64))?;
    let mut out = BufWriter::with_capacity(PAGE, &mut file);
    for &value in values {
        out.write_all(&value.to_le_bytes())?;
    }
    out.flush()?;
    drop(out);
    Ok(file)
}

fn export(state: &Store, pieces: usize, filename: &Path, per_cache: usize) -> io::Result<()> {
    let tmp = filename.with_extension("final-pending");
    let mut file = File::create(&tmp)?;
    file.seek(SeekFrom::Start(DENSE_HEADER as u64))?;
    let mut reader = state.reader(per_cache)?;
    let mut decoder = Decoder::new(pieces);
    let slots = canonical_slots(pieces);
    let mut positions = 0u64;
    let mut writer = BufWriter::with_capacity(PAGE, &mut file);
    let mut next_progress = Instant::now() + Duration::from_secs(15);
    for slot in 0..slots {
        if slot & 0xffff == 0 && Instant::now() >= next_progress {
            println!("export | {slot}/{slots} canonical slots");
            next_progress = Instant::now() + Duration::from_secs(15);
        }
        let white = reader.get(slot)?;
        let black = if let Some(mut pos) = decoder.position(slot) {
            pos.side_to_move = Side::Black;
            reader.child(pos, pieces)?
        } else {
            INVALID
        };
        for value in [white, black] {
            let (code, dtm) = match value {
                INVALID => (0, 0),
                DRAW => (3, 0),
                TERMINAL..=u16::MAX => (if win(value) { 4 } else { 2 }, value - TERMINAL),
                _ => return Err(invalid("Unresolved state")),
            };
            positions += u64::from(code != 0);
            let [lo, hi] = dtm.to_le_bytes();
            writer.write_all(&[code, lo, hi])?;
        }
    }
    writer.flush()?;
    drop(writer);
    let mut header = [0; DENSE_HEADER];
    header[..8].copy_from_slice(b"JSTBD201");
    for (offset, value) in [
        (8, 2),
        (12, pieces as u32),
        (16, 3),
        (20, 30),
        (40, 1),
        (44, 2),
    ] {
        header[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }
    header[24..32].copy_from_slice(&(slots as u64 * 2).to_le_bytes());
    header[32..40].copy_from_slice(&positions.to_le_bytes());
    file.rewind()?;
    file.write_all(&header)?;
    publish(file, &tmp, filename)
}

struct Lock(PathBuf);
impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if !(6..=7).contains(&args.len()) {
        return Err("Usage: tablebase_adaptive <pieces> <workers> <output> <identity-sha256> <memory-mib> <auto|ram|disk> [checkpoint-passes]".into());
    }
    let pieces: usize = args[0].parse()?;
    let workers: usize = args[1].parse()?;
    let identity: &[u8; 64] = args[3].as_bytes().try_into()?;
    let memory_mib: usize = args[4].parse()?;
    let mode = args[5].as_str();
    if !(1..=11).contains(&pieces)
        || !(1..=64).contains(&workers)
        || !identity.iter().all(u8::is_ascii_hexdigit)
        || usize::BITS != 64
        || !matches!(mode, "ram" | "disk" | "auto")
        || memory_mib < 32
    {
        return Err("Expected a 64-bit CPU, 1–11 pieces, 1–64 workers and at least 32 MiB".into());
    }
    let dir = Path::new(&args[2]);
    let count = canonical_slots(pieces);
    let budget = memory_mib
        .checked_mul(MIB)
        .ok_or_else(|| invalid("Invalid memory budget"))?;
    let overhead = (16 + 2 * workers) * MIB;
    let memory_required =
        4 * count + 2 * (1..pieces).map(canonical_slots).sum::<usize>() + overhead;
    let memory = mode != "disk" && memory_required <= budget;
    if mode == "ram" && !memory {
        return Err(invalid("RAM budget is too small for this level").into());
    }
    let cache_count = (pieces * workers).max(1);
    if budget < overhead + PAGE * (cache_count + 1) {
        return Err(invalid("RAM budget is too small for this worker count").into());
    }
    let interval = match args.get(6) {
        Some(value) => value.parse::<u32>()?,
        None if count >= 128 * MIB => 5,
        None => 1,
    };
    if interval == 0 {
        return Err(invalid("Checkpoint interval must be positive").into());
    }
    let lockfile = dir.join("rust-tablebase.lock");
    let mut fd = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&lockfile)?;
    let _lock = Lock(lockfile);
    writeln!(fd, "{}", std::process::id())?;
    drop(fd);
    let filename = dir.join(format!("endgames-{pieces}.jstb2"));
    if filename.exists() {
        return Err(invalid("Output shard already exists").into());
    }
    let checkpoint = dir.join(format!("endgames-{pieces}.adaptive-checkpoint"));
    let pending = checkpoint.with_extension("adaptive-pending");
    let mut resident_bytes = 0;
    let remaining = budget - overhead;
    let lower = (1..pieces)
        .map(|n| {
            let disk = Disk::lower(dir.join(format!("endgames-{n}.jstb2")), n)?;
            let bytes = 2 * canonical_slots(n);
            if memory
                || resident_bytes + bytes <= remaining / 2
                    && resident_bytes + bytes + PAGE * (cache_count + 1) <= remaining
            {
                resident_bytes += bytes;
                return Ok(Store::Memory(disk.load()?));
            }
            Ok(Store::Disk(disk))
        })
        .collect::<io::Result<Vec<_>>>()?;
    let solver = Solver {
        pieces,
        workers,
        per_cache: (remaining.saturating_sub(resident_bytes) / (cache_count + 1))
            .clamp(PAGE, 64 * MIB),
        lower,
    };
    let mut scratch = Vec::new();
    let mut state = None;
    let mut progress = Progress { phase: 0, pass: 0 };
    if checkpoint.exists() {
        progress = read_header(&checkpoint, count, identity)?;
        let disk = Disk::snapshot(&checkpoint, count);
        state = Some(if memory {
            Store::Memory(disk.load()?)
        } else {
            Store::Disk(disk)
        });
    }
    println!("pieces {pieces} | {} storage | {workers} workers | {count} canonical slots | resume phase {} pass {}",
        if memory {"RAM"} else {"disk"}, progress.phase, progress.pass);
    while progress.phase < 4 {
        let phase = progress.phase;
        let (changed, file) = advance(
            &solver,
            state.as_ref(),
            &mut scratch,
            memory,
            count,
            &pending,
            phase,
        )?;
        progress.pass += 1;
        let pass = progress.pass;
        match phase {
            0 => progress = Progress { phase: 1, pass: 0 },
            1 if changed == 0 => progress = Progress { phase: 2, pass: 0 },
            2 => progress = Progress { phase: 3, pass: 0 },
            3 if changed == 0 => progress.phase = 4,
            _ => {}
        }
        let saved = !memory || progress.phase != phase || pass % interval == 0;
        if saved {
            let mut file = match file {
                Some(file) => file,
                None => write_snapshot(&pending, &scratch)?,
            };
            save_header(&mut file, progress, identity)?;
            publish(file, &pending, &checkpoint)?;
        }
        state = Some(if memory {
            let previous = state.take();
            let current = Store::Memory(std::mem::take(&mut scratch));
            if let Some(Store::Memory(old)) = previous {
                scratch = old;
            }
            current
        } else {
            Store::Disk(Disk::snapshot(&checkpoint, count))
        });
        let label = ["initialize", "wdl", "finalize draws", "dtm"][phase as usize];
        let note = if saved { " (checkpoint saved)" } else { "" };
        println!("{label} pass {pass}: {changed} changed{note}");
    }
    drop(solver);
    drop(scratch);
    println!("exporting dense shard");
    export(
        state.as_ref().unwrap(),
        pieces,
        &filename,
        (budget / 4).clamp(PAGE, 128 * MIB),
    )?;
    fs::remove_file(checkpoint)?;
    println!("ready {}", filename.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_index_round_trips_large_slots_without_allocating_a_table() {
        for pieces in 1..=11 {
            let slots = canonical_slots(pieces);
            let mut decoder = Decoder::new(pieces);
            // An all-king assignment is valid for every subset of squares.
            let variants = 1 << (2 * pieces);
            let kings = (variants - 1) / 3;
            for rank in [0, (slots / variants) / 2, slots / variants - 1] {
                let slot = rank * variants + kings;
                let position = decoder.position(slot).unwrap();
                assert_eq!(encode(position, pieces, true), slot);
                let mirrored = Position {
                    white: flip_rows(flip_rows(position.black).reverse_bits()),
                    black: flip_rows(flip_rows(position.white).reverse_bits()),
                    kings: flip_rows(flip_rows(position.kings).reverse_bits()),
                    side_to_move: Side::Black,
                };
                assert_eq!(encode(mirrored, pieces, true), slot);
            }
        }
    }
}
