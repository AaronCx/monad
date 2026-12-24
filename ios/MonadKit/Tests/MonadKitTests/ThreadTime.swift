import Foundation

/// How long this thread has worked. What else the computer does at the time does not count, so a limit says something of the code alone. Only for a
/// test that computes and does not wait: it has to stay on its thread.
enum ThreadTime {
    static var now: Duration { .nanoseconds(Int64(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID))) }
}
