# -*- coding: utf-8 -*-
import sys
sys.path.insert(0, r".assistant/lib")
import primary_office_kit as kit
from docx.enum.text import WD_ALIGN_PARAGRAPH

doc = kit.create_primary_doc()

kit.add_worksheet_header(
    doc,
    "Phiếu bài tập 15 phút - Tiếng Việt",
    "Lớp 2A3  •  Tuần 15  •  Đọc hiểu và viết đoạn văn ngắn",
)

kit.add_section_heading(doc, "I. Đọc đoạn văn sau và làm bài tập")

reading = (
    "Chiều nay, em cùng mẹ ra vườn hái rau. Vườn rau xanh mướt, những luống cải xếp thẳng hàng. "
    "Mẹ bảo em tưới nước cho rau. Em xách chiếc bình nhỏ, tưới nhẹ nhàng từng luống. Nước mát rơi xuống lá. "
    "Mẹ khen em làm việc nhanh nhẹn và cẩn thận. Em cười thật tươi. Em hứa sẽ giúp mẹ mỗi chiều."
)
p = kit.add_para(doc, reading, size=14, space_before=2, space_after=6, line=1.25)
p.paragraph_format.left_indent = kit.Cm(0.4)
p.paragraph_format.right_indent = kit.Cm(0.4)

kit.add_mcq_auto(doc, 1, "Đoạn văn nói về việc gì?", [
    "Em cùng mẹ ra vườn hái rau",
    "Em chơi trong vườn cùng bạn",
    "Em đi học cùng mẹ",
    "Em ngủ trưa ở nhà",
])
kit.add_mcq_auto(doc, 2, "Mẹ bảo em làm gì?", [
    "Hái rau cải",
    "Tưới nước cho rau",
    "Quét sân vườn",
    "Nhổ cỏ dại",
])
kit.add_mcq_auto(doc, 3, "Mẹ khen em như thế nào?", [
    "Chậm chạp và vụng về",
    "Nhanh nhẹn và cẩn thận",
    "Chăm chỉ đọc sách",
    "Giỏi hát và múa",
])

kit.add_rich_para(doc, [("Câu 4. ", True, False),
    ("Trong câu \u201cEm xách chiếc bình nhỏ, tưới nhẹ nhàng từng luống.\u201d, "
     "hãy viết các từ chỉ hoạt động vào dòng dưới:", False, False)],
    size=13.5, space_before=6, space_after=2)
kit.add_handwriting_lines(doc, count=1)

kit.add_section_heading(doc, "II. Viết đoạn văn")
kit.add_rich_para(doc, [("Câu 5. ", True, False),
    ("Viết đoạn văn 3\u20134 câu kể một việc em đã giúp ba mẹ ở nhà. "
     "(Ví dụ: em đã làm gì? cùng ai? em cảm thấy thế nào?)", False, False)],
    size=13.5, space_before=2, space_after=2)
kit.add_handwriting_lines(doc, count=4)

kit.add_answer_key_page(
    doc,
    "Tiếng Việt 15 phút - Lớp 2A3 - Tuần 15",
    answers=[
        ("Câu 1", "A. Em cùng mẹ ra vườn hái rau (1 điểm)"),
        ("Câu 2", "B. Tưới nước cho rau (1 điểm)"),
        ("Câu 3", "B. Nhanh nhẹn và cẩn thận (1 điểm)"),
        ("Câu 4", "xách, tưới (2 điểm; mỗi từ 1 điểm)"),
        ("Câu 5", "Đoạn văn 3\u20134 câu kể đúng việc giúp ba mẹ, đủ ý mở \u2013 thân \u2013 kết, "
                  "viết hoa đầu câu, cuối câu có dấu chấm (5 điểm: nội dung 3đ, diễn đạt 1đ, chữ viết/dấu câu 1đ). "
                  "Mẫu tham khảo: \u201cChiều nay, em quét nhà giúp mẹ. Em quét sạch sàn nhà và xếp bàn ghế gọn gàng. "
                  "Mẹ khen em chăm chỉ. Em rất vui vì đã giúp được mẹ.\u201d"),
    ],
    notes="Chấm nhanh theo Thông tư 27: Câu 1\u20134 gắn kỹ năng nắm nội dung đoạn văn và tìm từ chỉ hoạt động; "
          "Câu 5 khuyến khích nhận xét cụ thể theo nội dung HS viết, không nhận xét chung chung.",
)

out = "Phieu_TiengViet_15phut_Lop2A3_Tuan15.docx"
doc.save(out)
print(out)
