DEFAULT_PAGE = 1;
DEFAULT_PAGE_LIMIT = 10;

const getPagination = (query) => {
  const page = Math.abs(query.page) || DEFAULT_PAGE;
  const limit = Math.abs(query.count) || DEFAULT_PAGE_LIMIT;
  const skip = (page - 1) * limit;
  return {
    skip,
    limit,
  };
};

/**
 * Inclusive local-day date range for Prisma filters.
 * YYYY-MM-DD end date is end-of-day so the full selected day is included.
 */
const getDateRangeFilter = (query) => {
  const now = new Date();
  const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  const defaultEnd = new Date(
    now.getFullYear(),
    now.getMonth() + 1,
    0,
    23,
    59,
    59,
    999
  );

  const ymd = (value) => {
    const m = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    return {
      y: Number(m[1]),
      mo: Number(m[2]) - 1,
      d: Number(m[3]),
    };
  };

  const parseStart = (value, fallback) => {
    if (!value) return fallback;
    const parts = ymd(value);
    if (parts) return new Date(parts.y, parts.mo, parts.d, 0, 0, 0, 0);
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? fallback : parsed;
  };

  const parseEnd = (value, fallback) => {
    if (!value) return fallback;
    const parts = ymd(value);
    if (parts) return new Date(parts.y, parts.mo, parts.d, 23, 59, 59, 999);
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return fallback;
    parsed.setHours(23, 59, 59, 999);
    return parsed;
  };

  return {
    gte: parseStart(query.startdate, defaultStart),
    lte: parseEnd(query.enddate, defaultEnd),
  };
};

module.exports = { getPagination, getDateRangeFilter };
