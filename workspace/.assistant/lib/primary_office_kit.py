# -*- coding: utf-8 -*-
"""
primary_office_kit.py — Reusable OOXML-safe Word toolkit for Vietnamese Primary School Teachers.
Provides: A4 layout, Times New Roman >= 13.5pt, ECMA-376 XML ordering, auto 1x4/2x2/4x1 MCQ grid,
dotted handwriting lines, fill-in-the-blank boxes, CV 2345 lesson plan tables, and answer key page.
"""
import os
from docx import Document
from docx.shared import Pt, Cm, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_ALIGN_VERTICAL
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

FONT_NAME = "Times New Roman"
DEFAULT_BODY_PT = 13.5

PPR_ORDER = [
    "pStyle", "keepNext", "keepLines", "pageBreakBefore", "framePr", "widowControl",
    "numPr", "suppressLineNumbers", "pBdr", "shd", "tabs", "suppressAutoHyphens",
    "kinsoku", "wordWrap", "overflowPunct", "topLinePunct", "autoSpaceDE",
    "autoSpaceDN", "bidi", "adjustRightInd", "snapToGrid", "spacing", "ind",
    "contextualSpacing", "mirrorIndents", "suppressOverlap", "jc", "textDirection",
    "textAlignment", "textboxTightWrap", "outlineLvl", "divId", "cnfStyle", "rPr",
    "sectPr", "pPrChange",
]

TBLPR_ORDER = [
    "tblStyle", "tblpPr", "tblOverlap", "bidiVisual", "tblStyleRowBandSize",
    "tblStyleColBandSize", "tblW", "jc", "tblCellSpacing", "tblInd", "tblBorders",
    "shd", "tblLayout", "tblCellMar", "tblLook", "tblCaption", "tblDescription",
    "tblPrChange",
]


def _insert_ordered(parent, child, order):
    tag = child.tag.split("}")[1]
    idx = order.index(tag)
    for existing in list(parent):
        if existing.tag == child.tag:
            parent.remove(existing)
    for existing in parent:
        etag = existing.tag.split("}")[1]
        if etag in order and order.index(etag) > idx:
            existing.addprevious(child)
            return
    parent.append(child)


def set_run_font(run, size=DEFAULT_BODY_PT, bold=False, italic=False, color=None, font_name=FONT_NAME):
    run.font.name = font_name
    run.font.size = Pt(size)
    run.bold = bold
    run.italic = italic
    if color:
        run.font.color.rgb = RGBColor(*color)
    rPr = run._element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    for attr in ("w:ascii", "w:hAnsi", "w:eastAsia", "w:cs"):
        rFonts.set(qn(attr), font_name)


def create_primary_doc(top_cm=1.5, bottom_cm=1.4, left_cm=1.8, right_cm=1.7, body_pt=DEFAULT_BODY_PT):
    doc = Document()
    sec = doc.sections[0]
    sec.page_width = Cm(21.0)
    sec.page_height = Cm(29.7)
    sec.top_margin = Cm(top_cm)
    sec.bottom_margin = Cm(bottom_cm)
    sec.left_margin = Cm(left_cm)
    sec.right_margin = Cm(right_cm)

    style = doc.styles["Normal"]
    style.font.name = FONT_NAME
    style.font.size = Pt(body_pt)
    rPr = style.element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    for attr in ("w:ascii", "w:hAnsi", "w:eastAsia", "w:cs"):
        rFonts.set(qn(attr), FONT_NAME)
    style.paragraph_format.space_after = Pt(4)
    style.paragraph_format.line_spacing = 1.12
    return doc


def add_para(doc, text="", size=DEFAULT_BODY_PT, bold=False, italic=False,
             align=WD_ALIGN_PARAGRAPH.LEFT, space_before=0, space_after=4,
             line=1.12, left_indent=None, keep_next=False):
    p = doc.add_paragraph()
    pf = p.paragraph_format
    pf.alignment = align
    pf.space_before = Pt(space_before)
    pf.space_after = Pt(space_after)
    pf.line_spacing = line
    if left_indent is not None:
        pf.left_indent = Cm(left_indent)
    pf.keep_with_next = keep_next
    pf.widow_control = True
    if text:
        r = p.add_run(text)
        set_run_font(r, size=size, bold=bold, italic=italic)
    return p


def add_rich_para(doc, parts, size=DEFAULT_BODY_PT, align=WD_ALIGN_PARAGRAPH.LEFT,
                  space_before=0, space_after=4, line=1.12, left_indent=None, keep_next=False):
    p = doc.add_paragraph()
    pf = p.paragraph_format
    pf.alignment = align
    pf.space_before = Pt(space_before)
    pf.space_after = Pt(space_after)
    pf.line_spacing = line
    if left_indent is not None:
        pf.left_indent = Cm(left_indent)
    pf.keep_with_next = keep_next
    pf.widow_control = True
    for text, bold, italic in parts:
        r = p.add_run(text)
        set_run_font(r, size=size, bold=bold, italic=italic)
    return p


def set_table_borders(table, val="single", sz=6, color="000000"):
    tblPr = table._tbl.tblPr
    borders = OxmlElement("w:tblBorders")
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        el = OxmlElement(f"w:{edge}")
        el.set(qn("w:val"), val)
        if val != "nil":
            el.set(qn("w:sz"), str(sz))
            el.set(qn("w:space"), "0")
            el.set(qn("w:color"), color)
        borders.append(el)
    _insert_ordered(tblPr, borders, TBLPR_ORDER)


def set_cell_margins(table, top=50, start=80, bottom=50, end=80):
    tblPr = table._tbl.tblPr
    mar = OxmlElement("w:tblCellMar")
    for side, val in (("top", top), ("left", start), ("bottom", bottom), ("right", end)):
        el = OxmlElement(f"w:{side}")
        el.set(qn("w:w"), str(val))
        el.set(qn("w:type"), "dxa")
        mar.append(el)
    _insert_ordered(tblPr, mar, TBLPR_ORDER)


def set_col_widths(table, widths_cm):
    table.autofit = False
    for row in table.rows:
        for i, w in enumerate(widths_cm):
            row.cells[i].width = Cm(w)
    grid = table._tbl.tblGrid
    for i, gc in enumerate(grid.findall(qn("w:gridCol"))):
        if i < len(widths_cm):
            gc.set(qn("w:w"), str(int(widths_cm[i] * 567)))


def fill_cell(cell, text, size=DEFAULT_BODY_PT, bold=False, italic=False, align=WD_ALIGN_PARAGRAPH.LEFT):
    cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
    p = cell.paragraphs[0]
    p.paragraph_format.alignment = align
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(0)
    p.paragraph_format.line_spacing = 1.08
    r = p.add_run(text)
    set_run_font(r, size=size, bold=bold, italic=italic)


def add_worksheet_header(doc, title, subtitle, class_name="2A3"):
    add_para(doc, title.upper(), size=16, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER, space_after=2, keep_next=True)
    add_para(doc, subtitle, size=13.5, italic=True, align=WD_ALIGN_PARAGRAPH.CENTER, space_after=6, keep_next=True)
    t = doc.add_table(rows=1, cols=3)
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    set_table_borders(t, val="nil")
    set_cell_margins(t, top=20, start=0, bottom=40, end=0)
    set_col_widths(t, [9.5, 3.8, 4.2])
    fill_cell(t.cell(0, 0), "Họ và tên: ............................................", size=13.5)
    fill_cell(t.cell(0, 1), f"Lớp: {class_name}", size=13.5, bold=True)
    fill_cell(t.cell(0, 2), "Nhận xét: ..............", size=13.5)


def add_section_heading(doc, text):
    p = add_para(doc, text, size=14, bold=True, space_before=6, space_after=4, keep_next=True)
    pPr = p._p.get_or_add_pPr()
    pBdr = OxmlElement("w:pBdr")
    bot = OxmlElement("w:bottom")
    bot.set(qn("w:val"), "single")
    bot.set(qn("w:sz"), "6")
    bot.set(qn("w:space"), "1")
    bot.set(qn("w:color"), "000000")
    pBdr.append(bot)
    _insert_ordered(pPr, pBdr, PPR_ORDER)
    return p


def _measure_max_cm(texts, pt_size=DEFAULT_BODY_PT):
    try:
        from PIL import ImageFont
        ttf = r"C:\Windows\Fonts\times.ttf"
        if os.path.exists(ttf):
            font = ImageFont.truetype(ttf, int(pt_size * 10))
            max_px = max(font.getlength(t) for t in texts)
            return (max_px / 10.0) * (2.54 / 72.0)
    except Exception:
        pass
    return max(len(t) for t in texts) * 0.22


def add_mcq_auto(doc, number, stem, options, size=DEFAULT_BODY_PT):
    """Automatically lays out A/B/C/D in 1x4, 2x2, or 4x1 based on real Times New Roman width."""
    add_rich_para(doc, [(f"Câu {number}. ", True, False), (stem, False, False)],
                  size=size, space_before=3, space_after=2, keep_next=True)
    labels = ["A", "B", "C", "D"]
    rendered = [f"{labels[i]}. {opt}" for i, opt in enumerate(options[:4])]
    max_cm = _measure_max_cm(rendered, size)

    if max_cm <= 3.9:
        cols, rows = 4, 1
        widths = [4.35] * 4
    elif max_cm <= 8.1:
        cols, rows = 2, 2
        widths = [8.7, 8.7]
    else:
        for line in rendered:
            add_para(doc, line, size=size, left_indent=0.6, space_after=2)
        return

    t = doc.add_table(rows=rows, cols=cols)
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    set_table_borders(t, val="nil")
    set_cell_margins(t, top=15, start=30, bottom=15, end=30)
    set_col_widths(t, widths)
    for i, text in enumerate(rendered):
        r_idx = 0 if rows == 1 else i // 2
        c_idx = i if rows == 1 else i % 2
        fill_cell(t.cell(r_idx, c_idx), text, size=size)


def add_handwriting_lines(doc, count=3, indent_cm=0.5, size=14):
    """Adds clean dotted handwriting lines for primary school students to write on printed sheets."""
    dots = "." * 86
    for _ in range(count):
        add_para(doc, dots, size=size, left_indent=indent_cm, space_before=2, space_after=5, line=1.25)


def add_cv2345_table(doc, rows_data):
    """
    Renders a standard Công văn 2345 2-column lesson plan table.
    rows_data: list of (activity_title, teacher_steps, student_steps)
    """
    t = doc.add_table(rows=1, cols=2)
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    set_table_borders(t, val="single", sz=6)
    set_cell_margins(t, top=60, start=90, bottom=60, end=90)
    set_col_widths(t, [9.0, 8.5])
    fill_cell(t.cell(0, 0), "Hoạt động của giáo viên", size=13.5, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)
    fill_cell(t.cell(0, 1), "Hoạt động của học sinh", size=13.5, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)

    for title, gv, hs in rows_data:
        r_head = t.add_row()
        merged = r_head.cells[0].merge(r_head.cells[1])
        fill_cell(merged, title, size=13.5, bold=True)
        r_body = t.add_row()
        set_col_widths(t, [9.0, 8.5])
        fill_cell(r_body.cells[0], gv, size=13.5)
        fill_cell(r_body.cells[1], hs, size=13.5)


def add_answer_key_page(doc, title, answers, notes=None):
    """Appends a clean teacher grading sheet on a new page."""
    doc.add_page_break()
    add_para(doc, "ĐÁP ÁN & HƯỚNG DẪN CHẤM NHANH", size=15, bold=True,
             align=WD_ALIGN_PARAGRAPH.CENTER, space_after=2, keep_next=True)
    add_para(doc, f"({title})", size=13, italic=True,
             align=WD_ALIGN_PARAGRAPH.CENTER, space_after=8, keep_next=True)
    for label, detail in answers:
        add_rich_para(doc, [(f"{label}: ", True, False), (detail, False, False)], size=13.5, space_after=3)
    if notes:
        add_para(doc, notes, size=13, italic=True, space_before=6)
