/* ByRefConst: a Basic array, structure and string reach C as `const T *` (a 3-byte generic pointer). */
struct Pt { unsigned int x; unsigned char y; unsigned long z; };
unsigned int sumc(const unsigned char *a, unsigned char n) {
    unsigned int s = 0;
    unsigned char i;
    for (i = 0; i < n; i++) s += a[i];
    return s;
}
unsigned long ptsum(const struct Pt *p) { return p->x + (unsigned long)p->y + p->z; }
unsigned char count_a(const char *s) { unsigned char n = 0; for (; *s; s++) if (*s == 'a') n++; return n; }
/* a literal table in flash, handed back to Basic's ByRef reader (same call in the other direction) */
static const unsigned char tbl[4] = {7, 8, 9, 10};
unsigned int sumtbl(void) { return sumc(tbl, 4); }
/* C calls a Basic routine with a const pointer to one of its own objects */
unsigned int rd(const struct Pt *p);
static struct Pt cell = {4321, 1, 2};
unsigned int viabasic(void) { return rd(&cell) + 1; }
