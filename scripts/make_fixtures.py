#!/usr/bin/env python3
"""Generate realistic test documents in tests/fixtures/.

Each fixture deliberately contains labels in the places real documents hide them:
split Word runs, headers/footers, VML watermarks, text boxes, DOCPROPERTY fields, tracked deletions, comments,
Excel header/footer codes, formula literals, pivot/chart caches, PowerPoint masters/notes, embedded chart workbooks,
core/app/custom properties, Microsoft Purview MSIP_Label_* properties and docMetadata/LabelInfo.xml.

Requires: python-docx, openpyxl, python-pptx.   Run: npm run fixtures
"""
import io
import os
import re
import zipfile

import docx
import openpyxl
import openpyxl.drawing.image
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls
from openpyxl.comments import Comment
from openpyxl.packaging.custom import StringProperty
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches

OUT = os.path.join(os.path.dirname(__file__), "..", "tests", "fixtures")
os.makedirs(OUT, exist_ok=True)
LOGO = os.path.join(OUT, "logo.png")
PHOTO = os.path.join(OUT, "photo.png")


def make_images():
    from PIL import Image, ImageDraw

    logo = Image.new("RGB", (120, 60), (20, 80, 200))
    ImageDraw.Draw(logo).rectangle([15, 25, 105, 35], fill=(255, 255, 255))
    logo.save(LOGO)
    photo = Image.new("RGB", (160, 100), (240, 240, 240))
    dr = ImageDraw.Draw(photo)
    for i in range(0, 160, 20):
        dr.line([(i, 0), (160 - i, 100)], fill=(200, 60, 60), width=3)
    photo.save(PHOTO)

LABEL_GUID = "3f5c2a1e-1111-4a2b-9c3d-0123456789ab"
SITE_GUID = "8a9b0c1d-2222-4e5f-a6b7-0123456789cd"
MSIP = [
    (f"MSIP_Label_{LABEL_GUID}_Enabled", "true"),
    (f"MSIP_Label_{LABEL_GUID}_SetDate", "2024-05-01T08:00:00Z"),
    (f"MSIP_Label_{LABEL_GUID}_Method", "Standard"),
    (f"MSIP_Label_{LABEL_GUID}_Name", "Confidential"),
    (f"MSIP_Label_{LABEL_GUID}_SiteId", SITE_GUID),
    (f"MSIP_Label_{LABEL_GUID}_ActionId", "aaaaaaaa-3333-4bbb-8ccc-0123456789ef"),
    (f"MSIP_Label_{LABEL_GUID}_ContentBits", "3"),
]
CUSTOM_EXTRA = [("Classification", "Restricted"), ("Project", "Apollo")]
LABELINFO = (
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>'
    '<clbl:labelList xmlns:clbl="http://schemas.microsoft.com/office/2020/mipLabelMetadata">'
    f'<clbl:label id="{{{LABEL_GUID}}}" enabled="1" method="Standard" siteId="{{{SITE_GUID}}}" removed="0"/>'
    "</clbl:labelList>"
)


def custom_xml(props):
    items = "".join(
        f'<property fmtid="{{D5CDD505-2E9C-101B-9397-08002B2CF9AE}}" pid="{i + 2}" name="{n}"><vt:lpwstr>{v}</vt:lpwstr></property>'
        for i, (n, v) in enumerate(props)
    )
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
        '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" '
        'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' + items + "</Properties>"
    )


def patch_zip(data, *, custom=None, labelinfo=False, company=None, replace=None):
    """Add custom.xml / LabelInfo.xml / Company to an OOXML package, fixing [Content_Types].xml and _rels/.rels."""
    zin = zipfile.ZipFile(io.BytesIO(data))
    files = {i.filename: zin.read(i.filename) for i in zin.infolist()}
    order = [i.filename for i in zin.infolist()]
    ct = files["[Content_Types].xml"].decode()
    rels = files["_rels/.rels"].decode()

    def add_part(path, content, ctype, reltype, rid):
        nonlocal ct, rels
        if path not in files:
            order.append(path)
        files[path] = content.encode() if isinstance(content, str) else content
        if f'PartName="/{path}"' not in ct:
            ct = ct.replace("</Types>", f'<Override PartName="/{path}" ContentType="{ctype}"/></Types>')
        if f'Target="{path}"' not in rels:
            rels = rels.replace("</Relationships>", f'<Relationship Id="{rid}" Type="{reltype}" Target="{path}"/></Relationships>')

    if custom is not None:
        add_part(
            "docProps/custom.xml",
            custom_xml(custom),
            "application/vnd.openxmlformats-officedocument.custom-properties+xml",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties",
            "rIdCustom",
        )
    if labelinfo:
        add_part(
            "docMetadata/LabelInfo.xml",
            LABELINFO,
            "application/vnd.ms-office.classificationlabels+xml",
            "http://schemas.microsoft.com/office/2020/02/relationships/classificationlabels",
            "rIdLabel",
        )
    if company and "docProps/app.xml" in files:
        app = files["docProps/app.xml"].decode()
        if "<Company>" in app:
            app = re.sub(r"<Company>.*?</Company>", f"<Company>{company}</Company>", app)
        elif "<Company/>" in app:
            app = app.replace("<Company/>", f"<Company>{company}</Company>")
        else:
            app = app.replace("</Properties>", f"<Company>{company}</Company></Properties>")
        files["docProps/app.xml"] = app.encode()
    for path, fn in (replace or {}).items():
        files[path] = fn(files[path].decode()).encode()
    files["[Content_Types].xml"] = ct.encode()
    files["_rels/.rels"] = rels.encode()

    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name in order:
            info = zipfile.ZipInfo(name, date_time=(2024, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, files[name])
    return out.getvalue()


def save(doc_or_wb):
    buf = io.BytesIO()
    doc_or_wb.save(buf)
    return buf.getvalue()


# ---------------------------------------------------------------------------------------------------------------- docx
def make_docx():
    d = docx.Document()
    cp = d.core_properties
    cp.title = "Q3 Plan - Confidential"
    cp.author = "Jane Doe"
    cp.last_modified_by = "John Roe"
    cp.keywords = "secret; finance"
    cp.subject = "Quarterly plan"

    sec = d.sections[0]
    # header: company logo picture + label split across runs (as Word does after spell-check)
    hp = sec.header.paragraphs[0]
    hp.add_run().add_picture(LOGO, width=docx.shared.Inches(0.8))
    hp.add_run("ACME ")
    hp.add_run("Confi")
    hp.add_run("dential")
    # VML WordArt watermark (what Design → Watermark → CONFIDENTIAL produces)
    wm = parse_xml(
        f'<w:r {nsdecls("w")} xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">'
        '<w:pict><v:shapetype id="_x0000_t136" coordsize="21600,21600" o:spt="136" path="m@7,l@8,m@5,21600l@6,21600e">'
        '<v:textpath on="t" fitshape="t"/></v:shapetype>'
        '<v:shape id="PowerPlusWaterMarkObject1" o:spid="_x0000_s2049" type="#_x0000_t136" '
        'style="position:absolute;margin-left:0;margin-top:0;width:527.85pt;height:131.95pt;rotation:315;z-index:-251657216" '
        'o:allowincell="f" fillcolor="silver" stroked="f"><v:fill opacity=".5"/>'
        '<v:textpath style="font-family:&quot;Calibri&quot;;font-size:1pt" string="CONFIDENTIAL"/></v:shape></w:pict></w:r>'
    )
    hp._p.append(wm)

    # footer: DOCPROPERTY field whose cached result is the label, plus plain label text
    fp = sec.footer.paragraphs[0]
    fp._p.append(
        parse_xml(
            f'<w:fldSimple {nsdecls("w")} w:instr=" DOCPROPERTY Classification \\* MERGEFORMAT ">'
            "<w:r><w:t>Restricted</w:t></w:r></w:fldSimple>"
        )
    )
    fp.add_run(" | Internal Use Only | Page ")
    # complex field: PAGE (no label) — must survive untouched
    for xml in (
        '<w:r {ns}><w:fldChar w:fldCharType="begin"/></w:r>',
        '<w:r {ns}><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>',
        '<w:r {ns}><w:fldChar w:fldCharType="separate"/></w:r>',
        '<w:r {ns}><w:t>1</w:t></w:r>',
        '<w:r {ns}><w:fldChar w:fldCharType="end"/></w:r>',
    ):
        fp._p.append(parse_xml(xml.format(ns=nsdecls("w"))))

    d.add_paragraph("STRICTLY CONFIDENTIAL")
    d.add_paragraph("This document contains confidential information about the plan.")
    d.add_paragraph("The Secretary approved the budget.")
    d.add_paragraph("本文件為公司機密文件，請勿外傳。")
    # complex DOCVARIABLE-like field whose result contains a label (must be unlinked when cut)
    p = d.add_paragraph("Status: ")
    for xml in (
        '<w:r {ns}><w:fldChar w:fldCharType="begin"/></w:r>',
        '<w:r {ns}><w:instrText xml:space="preserve"> DOCPROPERTY Status </w:instrText></w:r>',
        '<w:r {ns}><w:fldChar w:fldCharType="separate"/></w:r>',
        '<w:r {ns}><w:t>Top Secret</w:t></w:r>',
        '<w:r {ns}><w:fldChar w:fldCharType="end"/></w:r>',
    ):
        p._p.append(parse_xml(xml.format(ns=nsdecls("w"))))
    # tracked deletion that still lives in the file
    p = d.add_paragraph("Draft ")
    p._p.append(
        parse_xml(
            f'<w:del {nsdecls("w")} w:id="1" w:author="Jane Doe" w:date="2024-01-01T00:00:00Z">'
            '<w:r><w:delText xml:space="preserve">Sensitive </w:delText></w:r></w:del>'
        )
    )
    p.add_run("version")
    # VML text box with a label
    p = d.add_paragraph()
    p._p.append(
        parse_xml(
            f'<w:r {nsdecls("w")} xmlns:v="urn:schemas-microsoft-com:vml"><w:pict><v:shape style="width:200pt;height:40pt">'
            '<v:textbox><w:txbxContent><w:p><w:r><w:t>Internal Only</w:t></w:r></w:p></w:txbxContent></v:textbox>'
            "</v:shape></w:pict></w:r>"
        )
    )
    d.add_picture(PHOTO, width=docx.shared.Inches(2))  # ordinary body picture — not a logo
    para = d.add_paragraph("Reviewed by legal.")
    d.add_comment(para.runs, text="Do not distribute outside the team.", author="Reviewer")

    data = patch_zip(save(d), custom=MSIP + CUSTOM_EXTRA, labelinfo=True, company="ACME Corp")
    open(os.path.join(OUT, "sample.docx"), "wb").write(data)


# ---------------------------------------------------------------------------------------------------------------- xlsx
def make_xlsx():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Data"
    ws["A1"] = "Confidential"
    ws["A2"] = 42
    ws["B1"] = "Secretary"
    ws["B2"] = "Quarterly numbers - Highly Sensitive"
    ws["C1"] = '=IF(A2>0,"Internal Use Only","OK")'
    ws["D1"] = "Public figures"
    ws["A1"].comment = Comment("Contains sensitive data", "Reviewer")
    ws.oddHeader.center.text = "Strictly Confidential"
    ws.oddHeader.center.font = "Arial,Bold"
    ws.oddFooter.left.text = "Page &P"
    ws.oddFooter.right.text = "R&&D Confidential"  # && = literal ampersand in Excel header codes
    ws.add_image(openpyxl.drawing.image.Image(LOGO), "F1")
    ws2 = wb.create_sheet("Secret Data")
    ws2.add_image(openpyxl.drawing.image.Image(LOGO), "F1")  # same logo on two sheets
    ws2["A1"] = "Confidential"  # same shared string as Data!A1
    ws2["A2"] = "nothing here"
    wb.properties.creator = "Jane Doe"
    wb.properties.title = "Budget (Internal Use Only)"
    for n, v in MSIP + CUSTOM_EXTRA:
        wb.custom_doc_props.append(StringProperty(name=n, value=v))
    data = patch_zip(save(wb), labelinfo=True, company="ACME Corp")
    open(os.path.join(OUT, "sample.xlsx"), "wb").write(data)


# ---------------------------------------------------------------------------------------------------------------- pptx
def make_pptx():
    prs = Presentation()
    # footer placeholder text on the master (appears on every slide)
    master = prs.slide_master
    for ph in master.placeholders:
        if ph.placeholder_format.type is not None and "FOOTER" in str(ph.placeholder_format.type):
            ph.text_frame.text = "ACME Confidential"
    s1 = prs.slides.add_slide(prs.slide_layouts[0])
    s1.shapes.title.text = "Project Apollo"
    s1.placeholders[1].text = "Strictly Confidential"
    s2 = prs.slides.add_slide(prs.slide_layouts[1])
    s2.shapes.title.text = "Overview"
    s2.placeholders[1].text = "This deck is confidential. Growth is 12%."
    s2.notes_slide.notes_text_frame.text = "Internal only - do not distribute"
    for s in (s1, s2):
        s.shapes.add_picture(LOGO, Inches(8.5), Inches(0.2), width=Inches(1))  # same logo on two slides
    s2.shapes.add_picture(PHOTO, Inches(1), Inches(4), width=Inches(2))  # ordinary picture once
    s3 = prs.slides.add_slide(prs.slide_layouts[5])
    s3.shapes.title.text = "Numbers"
    cd = CategoryChartData()
    cd.categories = ["Confidential", "Public"]
    cd.add_series("Revenue", (10, 20))
    gf = s3.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(1), Inches(1.5), Inches(6), Inches(4), cd)
    gf.chart.has_title = True
    gf.chart.chart_title.text_frame.text = "Secret revenue"
    prs.core_properties.title = "Apollo - Confidential"
    prs.core_properties.author = "Jane Doe"
    data = patch_zip(save(prs), custom=MSIP + CUSTOM_EXTRA, labelinfo=True, company="ACME Corp")
    open(os.path.join(OUT, "sample.pptx"), "wb").write(data)


def make_table_xlsx():
    """An Excel table whose header names a label: header text must keep matching tableColumn/@name and the
    structured reference Tbl[Sensitive data] in a formula."""
    from openpyxl.worksheet.table import Table

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Item", "Sensitive data", "Owner"])
    ws.append(["A", "x", "Sensitive"])
    ws.append(["B", "y", "Ops"])
    ws.add_table(Table(displayName="Tbl", ref="A1:C3"))
    ws["E1"] = "=COUNTA(Tbl[Sensitive data])"
    wb.save(os.path.join(OUT, "table.xlsx"))


def make_libreoffice_variants():
    """The same documents re-saved by LibreOffice: a second producer with a different XML style
    (shared strings, different run splitting, header variants)."""
    import shutil
    import subprocess
    import tempfile

    tmp = tempfile.mkdtemp()
    for ext in ("docx", "xlsx", "pptx"):
        src = os.path.join(tmp, f"src.{ext}")
        shutil.copy(os.path.join(OUT, f"sample.{ext}"), src)
        outdir = os.path.join(tmp, ext)
        subprocess.run(["soffice", "--headless", "--convert-to", ext, "--outdir", outdir, src], check=True, capture_output=True, timeout=180)
        shutil.copy(os.path.join(outdir, f"src.{ext}"), os.path.join(OUT, f"sample_lo.{ext}"))
    shutil.rmtree(tmp)


def make_metafiles():
    """photo.png saved by LibreOffice as EMF and WMF: real metafiles that wrap a bitmap (EMR_STRETCHDIBITS + EMF+)."""
    import shutil
    import subprocess
    import tempfile

    tmp = tempfile.mkdtemp()
    shutil.copy(PHOTO, os.path.join(tmp, "photo.png"))
    for ext in ("emf", "wmf"):
        subprocess.run(["soffice", "--headless", "--convert-to", ext, "--outdir", tmp, os.path.join(tmp, "photo.png")], check=True, capture_output=True, timeout=180)
        shutil.copy(os.path.join(tmp, f"photo.{ext}"), os.path.join(OUT, f"photo.{ext}"))
    # a pure vector logo (no bitmap inside): a red square, a yellow Bezier shape and a blue circle with a black outline
    with open(os.path.join(tmp, "vector.svg"), "w") as f:
        f.write(
            '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200">'
            '<rect x="10" y="10" width="180" height="180" fill="#d02020"/>'
            '<circle cx="300" cy="100" r="80" fill="#2040c0" stroke="#000" stroke-width="8"/>'
            '<path d="M30 170 C 80 40, 120 40, 170 170 Z" fill="#f0c000"/></svg>'
        )
    for ext in ("emf", "wmf"):
        subprocess.run(["soffice", "--headless", "--convert-to", ext, "--outdir", tmp, os.path.join(tmp, "vector.svg")], check=True, capture_output=True, timeout=180)
        shutil.copy(os.path.join(tmp, f"vector.{ext}"), os.path.join(OUT, f"vector.{ext}"))
    shutil.rmtree(tmp)


ODF_NS = (
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
    'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" '
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" '
    'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" '
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" '
    'xmlns:dc="http://purl.org/dc/elements/1.1/" '
    'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" '
    'xmlns:xlink="http://www.w3.org/1999/xlink" '
    'xmlns:officeooo="http://openoffice.org/2009/office" '
    'xmlns:ooow="http://openoffice.org/2004/writer" office:version="1.3"'
)


def make_odf_extras():
    """Places LibreOffice keeps text that the sample documents do not have, saved by LibreOffice itself from flat XML:
    extras.odp: slide footer / date fields, a slide comment (officeooo:annotation), a slide name, a link address,
    and the template path in meta.xml; extras.odt: conditional and hidden text fields that keep their texts in
    attributes."""
    import shutil
    import subprocess
    import tempfile

    odp = f"""<?xml version="1.0" encoding="UTF-8"?>
<office:document {ODF_NS} office:mimetype="application/vnd.oasis.opendocument.presentation">
<office:meta><meta:template xlink:type="simple" xlink:actuate="onRequest" xlink:title="ACME Confidential" xlink:href="file:///C:/Users/jdoe/Templates/ACME.otp"/></office:meta>
<office:styles/><office:master-styles><style:master-page style:name="Default"/></office:master-styles>
<office:body><office:presentation>
<presentation:footer-decl presentation:name="ftr1">Confidential ACME footer</presentation:footer-decl>
<presentation:date-time-decl presentation:name="dtd1" presentation:source="fixed">Secret date text</presentation:date-time-decl>
<draw:page draw:name="Secret Roadmap" draw:master-page-name="Default" presentation:use-footer-name="ftr1" presentation:use-date-time-name="dtd1">
<draw:frame svg:x="1cm" svg:y="1cm" svg:width="10cm" svg:height="2cm"><draw:text-box><text:p>Plan <text:a xlink:type="simple" xlink:href="https://intranet.acme/secret-project">here</text:a></text:p></draw:text-box></draw:frame>
<officeooo:annotation svg:x="1cm" svg:y="1cm"><dc:creator>Jane Doe</dc:creator><dc:date>2026-01-01T00:00:00</dc:date><text:p>Looks fine</text:p></officeooo:annotation>
</draw:page>
</office:presentation></office:body></office:document>
"""
    odt = f"""<?xml version="1.0" encoding="UTF-8"?>
<office:document {ODF_NS} office:mimetype="application/vnd.oasis.opendocument.text">
<office:body><office:text>
<text:p>Status <text:conditional-text text:condition="ooow:1==1" text:string-value-if-true="Confidential draft" text:string-value-if-false="Secret final" text:current-value="true">Confidential draft</text:conditional-text> and <text:hidden-text text:condition="ooow:1==0" text:string-value="Secret note" text:is-hidden="false">Secret note</text:hidden-text></text:p>
</office:text></office:body></office:document>
"""
    tmp = tempfile.mkdtemp()
    for name, ext, body in (("extras", "odp", odp), ("extras", "odt", odt)):
        src = os.path.join(tmp, f"{name}.f{ext}")
        with open(src, "w", encoding="utf-8") as f:
            f.write(body)
        subprocess.run(["soffice", "--headless", "--convert-to", ext, "--outdir", tmp, src], check=True, capture_output=True, timeout=180)
        shutil.copy(os.path.join(tmp, f"{name}.{ext}"), os.path.join(OUT, f"{name}.{ext}"))
    shutil.rmtree(tmp)


def make_odf_variants():
    """The same documents saved as OpenDocument by LibreOffice (.odt / .ods / .odp): headers and footers in
    styles.xml, a text watermark shape, comments, slide notes, a chart object with its rendered replacement picture,
    and the MSIP / custom properties carried over into meta.xml."""
    import shutil
    import subprocess
    import tempfile

    tmp = tempfile.mkdtemp()
    for src_ext, ext in (("docx", "odt"), ("xlsx", "ods"), ("pptx", "odp")):
        src = os.path.join(tmp, f"src.{src_ext}")
        shutil.copy(os.path.join(OUT, f"sample.{src_ext}"), src)
        outdir = os.path.join(tmp, ext)
        subprocess.run(["soffice", "--headless", "--convert-to", ext, "--outdir", outdir, src], check=True, capture_output=True, timeout=180)
        shutil.copy(os.path.join(outdir, f"src.{ext}"), os.path.join(OUT, f"sample.{ext}"))
    shutil.rmtree(tmp)


if __name__ == "__main__":
    make_images()
    make_docx()
    make_xlsx()
    make_pptx()
    make_table_xlsx()
    make_libreoffice_variants()
    make_odf_variants()
    make_metafiles()
    make_odf_extras()
    print("fixtures written to", os.path.abspath(OUT))
