/**
 * When a file's first line has as many ";" as "," outside quotes (a European
 * header such as "Email;Name, as typed"), the reader chose "," and split every
 * row in the wrong place, so no row read as an email. A tie is now settled by the
 * lines below: the separator that gives the same number of cells on them as on
 * the first line. Synthetic data only.
 */
import { detectSeparator, parseCsv } from "@/lib/csv";
import { done, is } from "./check";

const tied = parseCsv("Email;Name, as typed\r\nzoé@x.com;Zoé, Dupont\r\nann@x.com;Ann\r\n");
is("a tie is settled by the rows below", tied.separator, ";");
is("so the header reads", tied.header, ["Email", "Name, as typed"]);
is("and every row", tied.rows, [["zoé@x.com", "Zoé, Dupont"], ["ann@x.com", "Ann"]]);

is("the other way round", detectSeparator("email,name; nick\na@x.com,Ann\nb@x.com,Bo; B\n"), ",");
is("a clear majority is kept as before", detectSeparator("a;b;c,d\n1;2;3\n"), ";");
is("a comma file is a comma file", detectSeparator("email,name\na@x.com,Ann\n"), ",");
is("the first line decides, whatever the rows hold more of", detectSeparator("Email;Note\na@x.com;one, two, three\nb@x.com;four, five, six\n"), ";");
is("a tie looks at the five lines below, and no further", detectSeparator(`Email;Name, as typed\n${"a@x.com;Ann\n".repeat(5)}${"a note, then\n".repeat(9)}`), ";");
is("so does it when lines end as on an old Mac", detectSeparator("Email;Note\ra@x.com;one, two, three\r"), ";");
is("a blank first line is not the first line", parseCsv("\r\n \nEmail;Name\r\na@x.com;Ann\r\n").header, ["Email", "Name"]);
is("a comma majority is kept, whatever the rows hold", detectSeparator("a,b,c;d\n1;2\n3;4\n"), ",");
is("a tie between a tab and a comma is settled the same way", [detectSeparator("Email\tName, as typed\na@x.com\tAnn\n"), detectSeparator("Email,Name\tnick\na@x.com,Ann\n"), detectSeparator("Email\tName; as typed\na@x.com\tAnn\n"), detectSeparator("a\tb,c")], ["\t", ",", "\t", ","]);
is("a tie under more tabs is a tab file", detectSeparator("a;b,c\td\te\n1;2\t3\t4\n"), "\t");
is("a file of one column stays whole", parseCsv("Email\na@x.com\nb@x.com\n").rows, [["a@x.com"], ["b@x.com"]]);
is("and its header names no separator", detectSeparator("Email\na@x.com, or b@x.com\n"), ",");
is("one line only, a tie stays a comma", detectSeparator("a;b,c"), ",");
is("quotes on the rows are not counted", detectSeparator("Email;Name, as typed\n\"x;y@z.com\";\"Ann, Lee\"\nb@x.com;Bo\n"), ";");
is("blank lines are not among the lines below", detectSeparator(`Email;Name, as typed\n${"\n".repeat(9)}a@x.com;Ann\n`), ";");
is("a line break inside quotes does not end a line", detectSeparator('a;b,c\n1;"x\n";2\n'), ",");

// A quotation mark that is not a cell's own, or never closes, must not hide the rest of the file from the count.
is("an inch mark in the header is part of its name", (({ separator, header, rows }) => [separator, header, rows])(parseCsv('Email;Name;Size 5"\na@x.com;Ann;5\nb@x.com;Bo;6\n')), [";", ["Email", "Name", 'Size 5"'], [["a@x.com", "Ann", "5"], ["b@x.com", "Bo", "6"]]]);
is("an inch mark on a row does not hide the rows below", detectSeparator('Size;Name, as typed\n5" TV;Ann\n6;Bo\n'), ";");
is("a mark never closed in the header still names the separator, and its line", (({ separator, unclosedQuote }) => [separator, unclosedQuote])(parseCsv('Email;Name;"Note\na@x.com;Ann;hi\n')), [";", 1]);
is("with tabs too", (({ separator, unclosedQuote }) => [separator, unclosedQuote])(parseCsv('Email\tName\t"Note\na@x.com\tAnn\thi\n')), ["\t", 1]);
is("a doubled mark inside quotes does not close them", detectSeparator('"a ""b"";c;d;e",f\n1,2\n'), ",");
is("spaces before a quote leave it a cell's start", detectSeparator('x, "a;b;c"\n1,2\n'), ",");
is("a row of empty cells above the header names the separator", detectSeparator(";;\nEmail;Name, as typed\n"), ";");
is("with tabs too", detectSeparator("\t\t\nEmail\tName, as typed\n"), "\t");

done();
