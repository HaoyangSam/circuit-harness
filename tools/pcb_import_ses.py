# -*- coding: utf-8 -*-
"""把 Freerouting 输出的 SES 回导进 KiCad 板文件。"""
import sys

import pcbnew

pcb_path, ses_path = sys.argv[1], sys.argv[2]
board = pcbnew.LoadBoard(pcb_path)
ok = pcbnew.ImportSpecctraSES(board, ses_path)
pcbnew.SaveBoard(pcb_path, board)

tracks = board.GetTracks()
segments = sum(1 for t in tracks if t.Type() == pcbnew.PCB_TRACE_T)
vias = sum(1 for t in tracks if t.Type() == pcbnew.PCB_VIA_T)
print("imported:", bool(ok))
print("tracks:", segments)
print("vias:", vias)
