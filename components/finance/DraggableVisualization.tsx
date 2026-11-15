'use client';

import { useState, useRef, useEffect } from 'react';
import { X, Maximize2, Minimize2, BarChart3, LineChart } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  BarChart,
  Bar,
  LineChart as RechartsLineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from 'recharts';
import { DailyBrickBarChart } from '@/components/charts/DailyBrickBarChart';
import { TradingLineChart } from '@/components/charts/TradingLineChart';
import { useThemeStore } from '@/store/themeStore';

interface DraggableVisualizationProps {
  isOpen: boolean;
  onClose: () => void;
  data: Record<string, string | number>[];
  title: string;
  chartType?: 'bar' | 'line';
  xAxisKey?: string;
  dataKeys?: {
    key: string;
    name: string;
    color: string;
  }[];
}

export function DraggableVisualization({
  isOpen,
  onClose,
  data,
  title,
  chartType = 'bar',
  xAxisKey = 'date',
  dataKeys = [],
}: DraggableVisualizationProps) {
  const isDark = useThemeStore((state) => state.theme) !== 'light';
  const [position, setPosition] = useState({ x: 100, y: 100 });
  const [size, setSize] = useState({ width: 600, height: 400 });
  const [isMaximized, setIsMaximized] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [resizeStart, setResizeStart] = useState({ x: 0, y: 0, width: 0, height: 0 });

  const containerRef = useRef<HTMLDivElement>(null);
  // Clickable legend (Batch 3.2): the charts below draw one series, so the legend picks which one is plotted.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const active = dataKeys.find((d) => d.key === activeKey) ?? dataKeys[0];
  const valueKey = active?.key || 'value';
  const metricLabel = active?.name || 'Amount';
  // Only money series get the rupee sign (a count or quantity is not currency).
  const isMoney = !active || /₹|amount/i.test(`${active.name} ${active.key}`);
  const fmt = (v: number) => (isMoney ? '₹' : '') + v.toLocaleString('en-IN');

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isDragging) {
        setPosition({
          x: e.clientX - dragStart.x,
          y: e.clientY - dragStart.y,
        });
      }
      if (isResizing) {
        const newWidth = Math.max(400, resizeStart.width + (e.clientX - resizeStart.x));
        const newHeight = Math.max(300, resizeStart.height + (e.clientY - resizeStart.y));
        setSize({ width: newWidth, height: newHeight });
      }
    };

    const handleMouseUp = () => {
      setIsDragging(false);
      setIsResizing(false);
    };

    if (isDragging || isResizing) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDragging, isResizing, dragStart, resizeStart]);

  const handleDragStart = (e: React.MouseEvent) => {
    if (isMaximized) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
    setDragStart({
      x: e.clientX - position.x,
      y: e.clientY - position.y,
    });
  };

  const handleResizeStart = (e: React.MouseEvent) => {
    if (isMaximized) return;
    e.preventDefault();
    e.stopPropagation();
    setIsResizing(true);
    setResizeStart({
      x: e.clientX,
      y: e.clientY,
      width: size.width,
      height: size.height,
    });
  };

  const toggleMaximize = () => {
    setIsMaximized(!isMaximized);
  };

  if (!isOpen) return null;

  return (
    <div
      ref={containerRef}
      className={cn(
        'fixed border rounded-none shadow-2xl z-50 flex flex-col overflow-hidden transition-colors duration-200',
        isDark ? 'bg-[#0A0A0A] border-[#272727] text-[#F2F2F2]' : 'bg-white border-[#e5e5e5] text-slate-900',
        isDragging && 'select-none cursor-move',
        isResizing && 'select-none',
        isMaximized && 'inset-4'
      )}
      style={
        isMaximized
          ? undefined
          : {
              left: position.x,
              top: position.y,
              width: size.width,
              height: size.height,
              userSelect: (isDragging || isResizing) ? 'none' : 'auto',
            }
      }
    >
      {/* Header */}
      <div
        className={cn(
          'flex items-center justify-between px-4 py-3 border-b select-none transition-colors',
          isDark ? 'bg-[#161616] border-[#272727]' : 'bg-slate-50 border-slate-200',
          !isMaximized && 'cursor-move'
        )}
        onMouseDown={handleDragStart}
        style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
      >
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-none bg-[#A77DFF]/15 text-[#A77DFF]">
            {chartType === 'bar' ? (
              <BarChart3 className="h-4 w-4" />
            ) : (
              <LineChart className="h-4 w-4" />
            )}
          </div>
          <h3 className="text-sm font-semibold">{title}</h3>
        </div>

        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 hover:bg-accent"
            onClick={toggleMaximize}
          >
            {isMaximized ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 hover:bg-destructive/10 hover:text-destructive"
            onClick={onClose}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* Content */}
      <div className={cn("flex-1 p-4 overflow-auto flex flex-col justify-center", isDark ? "bg-[#0A0A0A]" : "bg-white")} style={{ minHeight: '320px' }}>
        {!data || data.length === 0 ? (
          // Honest empty state: never draw generated or zero-filled bars in place of missing records.
          <div role="status" className="w-full min-h-[300px] flex items-center justify-center text-sm text-muted-foreground">
            No data to display yet.
          </div>
        ) : (
          <>
          {dataKeys.length > 1 && (
            <div className="mb-3 flex shrink-0 flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground" aria-label="Chart legend">
              {dataKeys.map((series) => {
                const on = series.key === valueKey;
                return (
                  <button
                    key={series.key}
                    type="button"
                    aria-pressed={on}
                    title={on ? `Showing ${series.name}` : `Show ${series.name}`}
                    onClick={() => setActiveKey(series.key)}
                    className={cn('inline-flex cursor-pointer items-center gap-1.5 transition-opacity hover:text-foreground', on ? 'text-foreground font-semibold' : 'opacity-50')}
                  >
                    <span className="h-2.5 w-2.5 shrink-0" style={{ backgroundColor: series.color }} />
                    {series.name}
                  </button>
                );
              })}
            </div>
          )}
          {chartType === 'bar' ? (
          <div className="w-full h-full min-h-[300px]">
            <DailyBrickBarChart
              data={data as any}
              dateKey={xAxisKey}
              valueKey={valueKey}
              metricLabel={metricLabel}
              colorTheme="purple"
              isDark={isDark}
              yAxisFormatter={fmt}
              tooltipValueFormatter={fmt}
              height="100%"
            />
          </div>
        ) : (
          <div className="w-full h-full min-h-[320px]">
            <TradingLineChart
              data={data}
              valueKey={valueKey}
              dateKey={xAxisKey}
              metricLabel={metricLabel}
              title={title}
              currencyPrefix={isMoney ? '₹' : ''}
              colorTheme="white"
              isDark={isDark}
              height="100%"
            />
          </div>
          )}
          </>
        )}
      </div>

      {/* Resize Handle */}
      {!isMaximized && (
        <div
          className="absolute bottom-0 right-0 w-4 h-4 cursor-se-resize group"
          onMouseDown={handleResizeStart}
        >
          <div className="absolute bottom-1 right-1 w-2 h-2 border-r-2 border-b-2 border-muted-foreground/40 group-hover:border-primary transition-colors" />
        </div>
      )}
    </div>
  );
}
