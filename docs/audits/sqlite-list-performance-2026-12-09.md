# SQLite record listing performance

SQLite record listings now restrict the existing directory-prefix predicate to an indexed range on the path primary key. The child-name filtering, cursor, deduplication and result sorting still use the existing logic.

In an in-memory SQLite benchmark on Intel macOS with Node 22.23.5 and 100,000 unrelated records, 50 listings took a median of 525.19 ms before and 2.23 ms after across nine alternating samples. The query plan changed from an index scan to a range search. Listing results matched for literal prefixes, Unicode, nested children, missing directories, cursor and limit cases.
