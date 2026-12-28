/**
 * A cell that opens a quote and never closes it swallowed the rest of the file into
 * that one cell: every row under it vanished from the import without a word. The reader
 * now says where the quote opened, and the studio's import refuses the file with that
 * line instead of bringing in what is left. Synthetic data only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCsv } from "@/lib/csv";
import { readSequenceCsv } from "@/lib/sequence-import";
import { done, is } from "./check";

const broken = parseCsv('Name,Email\n"Bob,b@x.com\nAnn,a@x.com\nCid,c@x.com\n');
is("a quote never closed is said, with the line it opened on", broken.unclosedQuote, 2);

is("a whole file says nothing", parseCsv('Name,Email\n"Bob, Jr",b@x.com\n"Ann\nLee",a@x.com\n').unclosedQuote, null);
is("a doubled quote inside a cell is not an open one", parseCsv('Name,Email\n"5"" screen",b@x.com\n').unclosedQuote, null);
is("a quote in the middle of a cell is text", parseCsv('Name,Email\nAnn "A" Lee,a@x.com\n').unclosedQuote, null);
is("the line counts lines inside earlier quoted cells", parseCsv('Name,Email\n"Ann\nLee",a@x.com\n"Bob,b@x.com\n').unclosedQuote, 4);

const tool = readFileSync(join(process.cwd(), "components/import-tool.tsx"), "utf8");
is("one ended by the next quoted cell's own mark is said too, on its line", parseCsv('Name,Email\n"Bob,b@x.com\nAnn,a@x.com\n"Eve, Jr",e@x.com\nLee,l@x.com\n').unclosedQuote, 2);
is("with two of them, the first is named", parseCsv('Name,Email\n"Bob,b@x.com\n"Eve, Jr",e@x.com\n"Lee,l@x.com\n"Kim, Jr",k@x.com\n').unclosedQuote, 2);
is("a cell over two lines with spaces after its end is whole", parseCsv('Name,Email\n"Ann\nLee" ,a@x.com\nBob,"b\nx"  \n"c\nd"').unclosedQuote, null);
is("a tab after its end too, unless the tab is the separator", [parseCsv('Name,Email\n"Ann\nLee"\t,a@x.com\n').unclosedQuote, parseCsv('Name\tEmail\n"Ann\nLee"\ta@x.com\n').rows], [null, [["Ann\nLee", "a@x.com"]]]);
const other = (rows: string) => parseCsv(rows).unclosedQuote;
is("a cell over two lines before another separator than the one read is said too: the rows cannot be told apart", [other('Name, first;Email, work\n"Ann\nLee";a@x.com\n'), other('Name, first, middle\tEmail\n"Ann\nLee"\ta@x.com\n')], [2, 2]);
is("so is one that swallowed rows, also when the next quoted cell begins with another separator", [other('Name,Email,Note\n"Bob,b@x.com,hi\nAnn,a@x.com,yo\nCid,c@x.com,"; see later"\n'), other('Name,Note\nBob,"hi\n"\tEve",x\nAnn,y\n'), other('Name,Note\nBob,"hi\n"; Eve",x\nAnn,y\n')], [2, 2, 2]);
is("a mark inside the words of a cell over two lines", parseCsv('Name,Email\n"Ann\n"hi" Lee",a@x.com\nBob,b@x.com\n').unclosedQuote, 2);
is("text after a cell that ends on its own line is kept, as before", (({ rows, unclosedQuote }) => [rows, unclosedQuote])(parseCsv('Name,Email\n"Ann" Lee,a@x.com\n')), [[["Ann Lee", "a@x.com"]], null]);
is("the import refuses such a file and names the line", /read\.unclosedQuote !== null[\s\S]{0,400}read\.unclosedQuote/.test(tool), true);

const sequence = readSequenceCsv('subject,body\n"Welcome,Hello there\nSecond,More\n');
is("a file of emails for a sequence is refused too, naming the line", [sequence.ok, sequence.report.map((r) => r.line)], [false, [2]]);

done();
