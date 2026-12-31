"""Verify a sampled OpenCL WDL pass against the CPU reference."""
import argparse
import ctypes as c
from pathlib import Path
import statistics
import struct
import time


KERNEL = b"""
__kernel void propagate(__global const uint *rows, __global const uchar *edges,
                        __global uchar *out, const uint count) {
    uint row = get_global_id(0);
    if (row >= count) return;
    uchar all_win = 1, any_loss = 0;
    for (uint i = rows[row]; i < rows[row + 1]; ++i) {
        uchar child = edges[i];
        any_loss |= child == 2;
        all_win &= child == 4;
    }
    out[row] = any_loss ? 4 : all_win ? 2 : 1;
}
"""


def opencl(sample, repeats):
    lib = c.CDLL("libOpenCL.so.1")
    ptr, uint, size, intp = c.c_void_p, c.c_uint, c.c_size_t, c.POINTER(c.c_int)
    buffers = []

    def function(name, result, *args):
        call = getattr(lib, "cl" + name)
        call.restype, call.argtypes = result, args
        return call

    def check(code):
        if code != 0:
            raise RuntimeError(f"OpenCL status {code}")

    setup_start = time.perf_counter()
    platform, device, error = ptr(), ptr(), c.c_int()
    check(function("GetPlatformIDs", c.c_int, uint, c.POINTER(ptr), ptr)(1, c.byref(platform), None))
    check(function("GetDeviceIDs", c.c_int, ptr, c.c_uint64, uint, c.POINTER(ptr), ptr)(
        platform, 4, 1, c.byref(device), None))
    name = c.create_string_buffer(256)
    check(function("GetDeviceInfo", c.c_int, ptr, uint, size, ptr, ptr)(
        device, 0x102B, len(name), name, None))
    context = function("CreateContext", ptr, ptr, uint, c.POINTER(ptr), ptr, ptr, intp)(
        None, 1, c.byref(device), None, None, c.byref(error))
    check(error.value)
    queue = program = kernel = None
    offsets, edges, expected = sample
    try:
        queue = function("CreateCommandQueue", ptr, ptr, ptr, c.c_uint64, intp)(
            context, device, 0, c.byref(error))
        check(error.value)
        source = c.c_char_p(KERNEL)
        program = function("CreateProgramWithSource", ptr, ptr, uint, c.POINTER(c.c_char_p), ptr, intp)(
            context, 1, c.byref(source), None, c.byref(error))
        check(error.value)
        status = function("BuildProgram", c.c_int, ptr, uint, c.POINTER(ptr), c.c_char_p, ptr, ptr)(
            program, 1, c.byref(device), None, None, None)
        if status:
            log = c.create_string_buffer(8192)
            function("GetProgramBuildInfo", c.c_int, ptr, ptr, uint, size, ptr, ptr)(
                program, device, 0x1183, len(log), log, None)
            raise RuntimeError(log.value.decode(errors="replace"))
        kernel = function("CreateKernel", ptr, ptr, c.c_char_p, intp)(program, b"propagate", c.byref(error))
        check(error.value)
        setup_ms = (time.perf_counter() - setup_start) * 1000
        create_buffer = function("CreateBuffer", ptr, ptr, c.c_uint64, size, ptr, intp)
        set_arg = function("SetKernelArg", c.c_int, ptr, uint, size, ptr)
        transfer_start = time.perf_counter()
        for index, (data, length) in enumerate([(offsets, len(offsets)), (edges, len(edges)), (None, len(expected))]):
            host = c.cast(c.c_char_p(data), ptr) if data is not None else None
            buffer = ptr(create_buffer(context, 36 if host else 2, length, host, c.byref(error)))
            check(error.value)
            buffers.append(buffer)
            check(set_arg(kernel, index, c.sizeof(ptr), c.byref(buffer)))
        count = uint(len(expected))
        check(set_arg(kernel, 3, c.sizeof(count), c.byref(count)))
        enqueue = function("EnqueueNDRangeKernel", c.c_int, ptr, ptr, uint, ptr, c.POINTER(size), ptr, uint, ptr, ptr)
        read = function("EnqueueReadBuffer", c.c_int, ptr, ptr, uint, size, size, ptr, uint, ptr, ptr)
        finish = function("Finish", c.c_int, ptr)
        check(finish(queue))
        upload_ms = (time.perf_counter() - transfer_start) * 1000
        global_size = size(len(expected))
        output = c.create_string_buffer(len(expected))
        kernel_times, read_times = [], []
        for _ in range(repeats):
            start = time.perf_counter()
            check(enqueue(queue, kernel, 1, None, c.byref(global_size), None, 0, None, None))
            check(finish(queue))
            kernel_times.append((time.perf_counter() - start) * 1000)
            start = time.perf_counter()
            check(read(queue, buffers[2], 1, 0, len(expected), output, 0, None, None))
            read_times.append((time.perf_counter() - start) * 1000)
            if output.raw != expected:
                raise RuntimeError("GPU result differs from the JS reference")
        print(f"{name.value.decode()}  setup={setup_ms:.2f} ms  upload={upload_ms:.2f} ms  "
              f"kernel={statistics.median(kernel_times):.2f} ms  read={statistics.median(read_times):.2f} ms")
    finally:
        for buffer in buffers:
            function("ReleaseMemObject", c.c_int, ptr)(buffer)
        for kind, obj in [("Kernel", kernel), ("Program", program), ("CommandQueue", queue), ("Context", context)]:
            if obj:
                function("Release" + kind, c.c_int, ptr)(obj)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sample", type=Path)
    parser.add_argument("--repeats", type=int, default=7)
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats must be positive")
    offsets, edges, expected = ((args.sample / name).read_bytes() for name in
                                 ("offsets.u32", "edges.u8", "expected.u8"))
    if len(offsets) != 4 * (len(expected) + 1) or not edges or not expected:
        raise ValueError("Invalid sample sizes")
    rows = struct.unpack(f"<{len(expected)+1}I", offsets)
    if rows[0] != 0 or rows[-1] != len(edges) or any(a > b for a, b in zip(rows, rows[1:])):
        raise ValueError("Invalid offset range")
    opencl((offsets, edges, expected), args.repeats)


if __name__ == "__main__":
    main()
