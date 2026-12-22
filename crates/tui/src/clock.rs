//! Local time for the session list: the ledger stores UTC, a person reads their own clock.

/// Days since the epoch of a civil date (Howard Hinnant's algorithm).
fn days(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// `YYYY-MM-DD` of a time in seconds since the epoch, in UTC.
pub fn utc_date(secs: i64) -> String {
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Seconds since the epoch of `YYYY-MM-DDTHH:MM…` in UTC.
fn parse(utc: &str) -> Option<i64> {
    let n = |r: std::ops::Range<usize>| utc.get(r)?.parse::<i64>().ok();
    Some(days(n(0..4)?, n(5..7)?, n(8..10)?) * 86_400 + n(11..13)? * 3600 + n(14..16)? * 60)
}

pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs()) as i64
}

/// The local date of a time in seconds since the epoch.
pub fn local_date(secs: i64) -> String {
    utc_date(secs + offset(secs))
}

/// The ledger's UTC time as the local (`YYYY-MM-DD`, `HH:MM`).
pub fn local(utc: &str) -> Option<(String, String)> {
    let t = parse(utc)?;
    let t = t + offset(t);
    let s = t.rem_euclid(86_400);
    Some((utc_date(t), format!("{:02}:{:02}", s / 3600, s % 3600 / 60)))
}

/// A day header: `Today`, `Yesterday`, else `Sun 20 Dec`, with the year when it is not this one.
pub fn day_label(date: &str, now: i64) -> String {
    let today = local_date(now);
    if date == today {
        return "Today".into();
    }
    if date == utc_date(now + offset(now) - 86_400) {
        return "Yesterday".into();
    }
    let n = |r: std::ops::Range<usize>| date.get(r).and_then(|s| s.parse::<i64>().ok());
    let (Some(y), Some(m), Some(d)) = (n(0..4), n(5..7), n(8..10)) else { return date.to_string() };
    let month = "JanFebMarAprMayJunJulAugSepOctNovDec".get((m as usize).saturating_sub(1) * 3..m as usize * 3).unwrap_or_default();
    // The epoch was a Thursday.
    let week = (days(y, m, d) + 4).rem_euclid(7) as usize * 3;
    let label = format!("{} {d} {month}", &"SunMonTueWedThuFriSat"[week..week + 3]);
    if today.get(..4) == date.get(..4) { label } else { format!("{label} {y}") }
}

/// Seconds local time is ahead of UTC at `secs`. Tests run in UTC.
#[cfg(test)]
fn offset(_: i64) -> i64 {
    0
}

#[cfg(not(test))]
fn offset(secs: i64) -> i64 {
    system_offset(secs)
}

#[cfg(unix)]
fn system_offset(secs: i64) -> i64 {
    // SAFETY: `tm` is plain data that `localtime_r` fills; both pointers outlive the call.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        let t = secs as libc::time_t;
        if libc::localtime_r(&t, &mut tm).is_null() { 0 } else { tm.tm_gmtoff as i64 }
    }
}

#[cfg(windows)]
fn system_offset(secs: i64) -> i64 {
    use std::ffi::c_void;
    #[link(name = "kernel32", kind = "raw-dylib")]
    extern "system" {
        fn FileTimeToSystemTime(file: *const u64, system: *mut [u16; 8]) -> i32;
        fn SystemTimeToFileTime(system: *const [u16; 8], file: *mut u64) -> i32;
        fn SystemTimeToTzSpecificLocalTime(zone: *const c_void, utc: *const [u16; 8], local: *mut [u16; 8]) -> i32;
    }
    // A FILETIME counts 100 ns from 1601.
    let utc = (secs + 11_644_473_600) as u64 * 10_000_000;
    let (mut st, mut lt, mut local) = ([0u16; 8], [0u16; 8], 0u64);
    // SAFETY: a SYSTEMTIME is eight u16 and a FILETIME eight bytes, here little-endian; a null zone is the current one.
    let ok = unsafe { FileTimeToSystemTime(&utc, &mut st) != 0 && SystemTimeToTzSpecificLocalTime(std::ptr::null(), &st, &mut lt) != 0 && SystemTimeToFileTime(&lt, &mut local) != 0 };
    if ok { (local as i64 - utc as i64) / 10_000_000 } else { 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_are_named_as_a_person_reads_them() {
        let now = parse("2026-12-22T09:00:00Z").unwrap();
        assert_eq!(day_label("2026-12-22", now), "Today");
        assert_eq!(day_label("2026-12-21", now), "Yesterday");
        assert_eq!(day_label("2026-12-20", now), "Sun 20 Dec");
        assert_eq!(day_label("2025-02-28", now), "Fri 28 Feb 2025");
        assert_eq!(day_label("bad", now), "bad");
        assert_eq!(local("2024-02-29T23:59:10Z"), Some(("2024-02-29".into(), "23:59".into())));
        assert_eq!(local("?"), None);
    }

    #[test]
    fn the_system_offset_is_a_real_one() {
        let o = system_offset(now());
        assert!((-12 * 3600..=14 * 3600).contains(&o) && o % 900 == 0, "{o}");
    }
}
